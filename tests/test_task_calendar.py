#!/usr/bin/env python3

import os
import time
import unittest
from datetime import date, datetime, timezone
from unittest.mock import patch

import task_calendar as app


class LocalZone:
    """Pin the process time zone for one test; local() reads it."""

    def __init__(self, name):
        self.name = name

    def __enter__(self):
        self.saved = os.environ.get("TZ")
        os.environ["TZ"] = self.name
        time.tzset()

    def __exit__(self, *exc):
        if self.saved is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = self.saved
        time.tzset()


def stamp(year, month, day, hour=0, minute=0):
    """A local wall-clock time as Taskwarrior's UTC export stamp."""
    when = datetime(year, month, day, hour, minute).astimezone(timezone.utc)
    return when.strftime("%Y%m%dT%H%M%SZ")


class ValidationTests(unittest.TestCase):
    def test_false_is_not_an_alias_for_clear(self):
        for field in ("priority", "project", "remind", "tags", "recur"):
            with self.subTest(field=field):
                with self.assertRaises(app.Refused):
                    app.field_args({field: False})

    def test_explicit_empty_values_clear_fields(self):
        self.assertEqual(
            app.field_args(
                {
                    "priority": "",
                    "project": None,
                    "remind": "",
                    "tags": [],
                    "scheduled": None,
                    "due": "",
                }
            ),
            ["scheduled:", "due:", "priority:", "project:", "remind:", "tags:"],
        )

    def test_unknown_fields_are_rejected(self):
        with self.assertRaisesRegex(app.Refused, "unknown field"):
            app.field_args({"description": "ok", "typo": "ignored before"})

    def test_recurrence_periods_are_taskwarriors_own(self):
        for period in ("daily", "weekdays", "weekly", "biweekly", "monthly",
                       "quarterly", "yearly", "2w", "3m", "10d", "1q", "2y"):
            with self.subTest(period=period):
                self.assertIn(f"recur:{period}",
                              app.field_args({"recur": period,
                                              "due": "2026-09-07T10:00:00"}))
        for period in ("hourly", "0d", "1000d", "2 w", "P1W", "weekly;",
                       "WEEKLY", "3", "d"):
            with self.subTest(period=period), self.assertRaises(app.Refused):
                app.field_args({"recur": period})

    def test_a_series_repeats_due_never_scheduled(self):
        with self.assertRaisesRegex(app.Refused, "cannot be scheduled"):
            app.field_args({"recur": "weekly", "due": "2026-09-07T10:00:00",
                            "scheduled": "2026-09-07T09:00:00"})
        with self.assertRaisesRegex(app.Refused, "needs a due"):
            app.field_args({"recur": "weekly", "due": ""})
        with self.assertRaisesRegex(app.Refused, "needs a due"):
            app.add_args({"description": "sync", "recur": "weekly"})
        self.assertEqual(
            app.add_args({"description": "sync", "recur": "weekly", "scheduled": "",
                          "due": "2026-09-07T10:00:00",
                          "until": "2026-12-31T00:00:00"}),
            ["add", "scheduled:", "due:2026-09-07T10:00:00",
             "until:2026-12-31T00:00:00", "recur:weekly", "--", "sync"],
        )

    def test_series_edits_move_only_the_template_start(self):
        uuid = "33333333-3333-4333-8333-333333333333"
        calls = app.series_calls(uuid, {"due": "2026-09-07T11:00:00",
                                        "project": "work"})
        self.assertEqual(calls, [
            [app.series_filter(uuid), "modify", "project:work"],
            [uuid, "modify", "due:2026-09-07T11:00:00"],
        ])
        self.assertIn(f"parent:{uuid} and ( status:pending or status:waiting )",
                      app.series_filter(uuid))

    def test_series_edits_are_validated_whole_before_any_write(self):
        uuid = "33333333-3333-4333-8333-333333333333"
        for body in ({}, {"scheduled": "2026-09-07T09:00:00"}, {"recur": ""},
                     {"recur": None}, {"due": ""}, {"due": None},
                     {"project": "fine", "due": "not a date"},
                     {"due": "2026-09-07T11:00:00", "project": "a b"}):
            with self.subTest(body=body), self.assertRaises(app.Refused):
                app.series_calls(uuid, body)

    def test_query_window_is_strict(self):
        self.assertEqual(
            app.want_view("from=2026-09-07&to=2026-09-13"),
            ((date(2026, 9, 7), date(2026, 9, 13)), app.NO_FILTER),
        )
        for query in (
            "from=&to=",
            "from=2026-09-07&from=2026-09-08&to=2026-09-13",
            "from=2026-09-07&to=2026-09-13&extra=yes",
            "&".join(f"extra{index}=yes" for index in range(9)),
        ):
            with self.subTest(query=query), self.assertRaises(app.Refused):
                app.want_view(query)

    def test_query_window_is_capped_beyond_the_month_view(self):
        self.assertEqual(app.want_view("from=2026-02-22&to=2026-04-06")[0],
                         (date(2026, 2, 22), date(2026, 4, 6)))
        self.assertEqual(app.want_view("from=2026-01-01&to=2026-03-03")[0][1],
                         date(2026, 3, 3))
        with self.assertRaisesRegex(app.Refused, "longer than 62 days"):
            app.want_view("from=2026-01-01&to=2026-03-04")
        with self.assertRaisesRegex(app.Refused, "longer than"):
            app.want_view("from=1900-01-01&to=2100-01-01")

    def test_query_backlog_filter_takes_exact_names_once(self):
        self.assertEqual(
            app.want_view("from=2026-09-07&to=2026-09-13&project=home+lab&tag=n%C3%A4chste"),
            ((date(2026, 9, 7), date(2026, 9, 13)), ("home lab", "nächste")),
        )
        self.assertEqual(app.want_view("project=&tag=")[1], app.NO_FILTER)
        self.assertEqual(app.want_view("tag=next"), (None, ("", "next")))
        for query in ("project=a&project=b", "tag=a%0Ab", "project=" + "x" * 513):
            with self.subTest(query=query[:40]), self.assertRaises(app.Refused):
                app.want_view(query)


class CollectionTests(unittest.TestCase):
    def test_window_becomes_a_taskwarrior_overlap_filter(self):
        filters = app.dated_filters((date(2026, 9, 7), date(2026, 9, 13)))
        self.assertEqual(filters[0], "status.not:deleted")
        self.assertIn("scheduled.before:2026-09-14", filters[1])
        self.assertIn("due.before:2026-09-14", filters[1])
        self.assertIn("scheduled.after:2026-09-06", filters[1])
        self.assertIn("due.after:2026-09-06", filters[1])
        combined = app.collection_filters((date(2026, 9, 7), date(2026, 9, 13)))
        self.assertIn("( status:pending or status:waiting )", combined[1])

    def test_backlog_limit_is_reported_instead_of_silent(self):
        backlog = [
            {
                "uuid": f"00000000-0000-4000-8000-{index:012d}",
                "description": f"task {index}",
                "status": "pending",
                "urgency": index,
            }
            for index in range(105)
        ]
        with patch.object(app, "export_tasks", return_value=backlog):
            result = app.collect((date(2026, 9, 7), date(2026, 9, 13)))
        self.assertEqual(len(result["backlog"]), 100)
        self.assertEqual(result["backlogTotal"], 105)
        self.assertTrue(result["backlogTruncated"])
        self.assertEqual(result["backlog"][0]["description"], "task 104")

    def test_backlog_keeps_export_order_for_tied_and_invalid_urgency(self):
        values = ["bad", "nan", "inf", "-inf", None, -4, 9, "9", 9.0, 0]
        source = [{"status": "pending", "description": f"task {index}", "urgency": value}
                  for index, value in enumerate(values)]
        with patch.object(app, "export_tasks", return_value=source):
            with patch.object(app, "MAX_BACKLOG", 6):
                result = app.collect()
        self.assertEqual([task["description"] for task in result["backlog"]],
                         ["task 6", "task 7", "task 8", "task 0", "task 1", "task 2"])
        self.assertEqual(result["backlogTotal"], 10)
        self.assertTrue(result["backlogTruncated"])

    def test_project_and_tag_counts_cover_all_active_tasks_before_truncation(self):
        source = [
            {"status": "pending", "project": "work", "tags": ["next", "next"]},
            {"status": "waiting", "project": "work", "tags": ["later"],
             "due": stamp(2027, 1, 1)},
            {"status": "pending", "project": "home", "tags": ["next", "later"],
             "due": stamp(2026, 9, 8)},
            {"status": "completed", "project": "archived", "tags": ["old"],
             "due": stamp(2026, 9, 8)},
            {"status": "deleted", "project": "removed", "tags": ["removed"]},
            {"status": "recurring", "project": "template", "tags": ["series"],
             "recur": "daily", "due": stamp(2026, 9, 8)},
        ]
        with patch.object(app, "export_tasks", return_value=source) as export:
            with patch.object(app, "MAX_BACKLOG", 0):
                result = app.collect((date(2026, 9, 7), date(2026, 9, 13)))
        export.assert_called_once_with(
            app.collection_filters((date(2026, 9, 7), date(2026, 9, 13)))
        )
        self.assertEqual(result["projects"], [
            {"name": "home", "count": 1}, {"name": "work", "count": 2},
        ])
        self.assertEqual(result["tags"], [
            {"name": "later", "count": 2}, {"name": "next", "count": 2},
        ])
        self.assertEqual(result["backlog"], [])
        self.assertEqual(result["backlogTotal"], 1)
        self.assertTrue(result["backlogTruncated"])
        self.assertFalse(any(task["project"] == "work" for task in result["tasks"]))
        self.assertEqual(sum(task["virtual"] for task in result["tasks"]), 6)

    def test_backlog_filter_applies_before_the_cap(self):
        def undated(index, project, tags):
            return {"uuid": f"00000000-0000-4000-8000-{index:012d}",
                    "description": f"task {index}", "status": "pending",
                    "urgency": index, "project": project, "tags": tags}

        # Matching lab tasks fall below the unfiltered cap.
        source = [undated(1000 + index, "home", ["next"]) for index in range(100)]
        source += [undated(index, "lab", ["next"] if index % 2 else ["read"])
                   for index in range(6)]
        source.append({"status": "waiting", "project": "lab", "tags": ["next"],
                       "description": "waiting is not backlog"})
        window = (date(2026, 9, 7), date(2026, 9, 13))
        with patch.object(app, "export_tasks", return_value=source):
            unfiltered = app.collect(window)
            lab = app.collect(window, ("lab", ""))
            lab_next = app.collect(window, ("lab", "next"))
            tag_only = app.collect(window, ("", "read"))
        self.assertFalse(any(task["project"] == "lab" for task in unfiltered["backlog"]))
        self.assertEqual(unfiltered["backlogFilter"], {"project": "", "tag": ""})
        self.assertEqual([task["description"] for task in lab["backlog"]],
                         [f"task {index}" for index in range(5, -1, -1)])
        self.assertEqual((lab["backlogTotal"], lab["backlogTruncated"]), (6, False))
        self.assertEqual(lab["backlogFilter"], {"project": "lab", "tag": ""})
        self.assertEqual([task["description"] for task in lab_next["backlog"]],
                         ["task 5", "task 3", "task 1"])
        self.assertEqual(tag_only["backlogTotal"], 3)
        self.assertEqual(lab["projects"], unfiltered["projects"])
        self.assertEqual(lab["projects"], [{"name": "home", "count": 100},
                                           {"name": "lab", "count": 7}])

    def test_backlog_filter_matches_names_exactly(self):
        source = [
            {"status": "pending", "project": "lab.sub", "tags": ["next"]},
            {"status": "pending", "project": "Lab", "tags": ["Next"]},
            {"status": "pending", "project": "lab", "tags": "next"},
        ]
        with patch.object(app, "export_tasks", return_value=source):
            self.assertEqual(app.collect(None, ("lab", ""))["backlogTotal"], 1)
            self.assertEqual(app.collect(None, ("", "next"))["backlogTotal"], 1)
            self.assertEqual(app.collect(None, ("lab", "next"))["backlogTotal"], 0)

    def test_project_and_tag_inventory_accepts_unassigned_and_malformed_metadata(self):
        source = [
            {"status": "pending"},
            {"status": "waiting", "project": None, "tags": "next"},
            {"status": "pending", "project": [], "tags": [None, {}, "", "ok"]},
        ]
        with patch.object(app, "export_tasks", return_value=source):
            result = app.collect(None)
        self.assertEqual(result["projects"], [])
        self.assertEqual(result["tags"], [{"name": "ok", "count": 1}])

    def test_malformed_task_output_is_a_gateway_error(self):
        with patch.object(app, "run_task", return_value="not json"):
            with self.assertRaisesRegex(app.TaskError, "invalid JSON"):
                app.export_tasks(["status:pending"])

    def test_only_the_anchor_controls_all_day_placement(self):
        scheduled = datetime(2026, 9, 7, 9, tzinfo=timezone.utc)
        midnight_due = datetime(2026, 9, 8, 0, tzinfo=timezone.utc)
        self.assertFalse(app.shape({}, scheduled, midnight_due)["allDay"])
        self.assertTrue(app.shape({}, midnight_due, None)["allDay"])


class MutationTests(unittest.TestCase):
    def test_committed_write_is_acknowledged_when_readback_fails(self):
        call = ["add", "--", "one task"]
        with patch.object(app, "run_task") as run:
            with patch.object(app, "collect", side_effect=app.TaskError("export failed")):
                result = app.change_task([call], None)
        self.assertEqual(result, {"saved": True, "refreshError": "export failed"})
        run.assert_called_once_with(call, write=True)

    def test_readback_after_a_write_keeps_the_backlog_filter(self):
        window = (date(2026, 9, 7), date(2026, 9, 13))
        with patch.object(app, "run_task"):
            with patch.object(app, "collect", return_value={}) as collect:
                app.change_task([["add", "--", "one task"]], window, ("lab", "next"))
        collect.assert_called_once_with(window, ("lab", "next"))

    def test_write_failure_still_raises_without_readback(self):
        with patch.object(app, "run_task", side_effect=app.TaskError("write failed")):
            with patch.object(app, "collect") as collect:
                with self.assertRaisesRegex(app.TaskError, "write failed"):
                    app.change_task([["add", "--", "one task"]], None)
        collect.assert_not_called()


SERIES = "33333333-3333-4333-8333-333333333333"


def template(recur, due, **fields):
    return {"uuid": SERIES, "status": "recurring", "description": "series",
            "recur": recur, "due": due, **fields}


def dues(found):
    return [when.strftime("%Y-%m-%d %H:%M %a") for when in found]


class RecurrenceTests(unittest.TestCase):
    """occurrences() has to land where Taskwarrior's recur.cpp will."""

    def setUp(self):
        self.zone = LocalZone("Asia/Seoul")
        self.zone.__enter__()
        self.addCleanup(self.zone.__exit__)

    def project(self, recur, due, first, last, **fields):
        return dues(app.occurrences(template(recur, due, **fields), (first, last)))

    def test_weekly_skips_the_occurrences_already_created(self):
        self.assertEqual(
            self.project("weekly", stamp(2026, 9, 2, 10), date(2026, 8, 31),
                         date(2026, 9, 20), mask="-X"),
            ["2026-09-16 10:00 Wed"],
        )

    def test_until_is_inclusive(self):
        self.assertEqual(
            self.project("weekly", stamp(2026, 9, 2, 10), date(2026, 9, 1),
                         date(2026, 12, 31), until=stamp(2026, 9, 16, 10)),
            ["2026-09-02 10:00 Wed", "2026-09-09 10:00 Wed", "2026-09-16 10:00 Wed"],
        )

    def test_a_month_end_clamp_sticks_to_later_months(self):
        self.assertEqual(
            self.project("monthly", stamp(2027, 1, 31, 9), date(2027, 1, 1),
                         date(2027, 4, 30)),
            ["2027-01-31 09:00 Sun", "2027-02-28 09:00 Sun",
             "2027-03-28 09:00 Sun", "2027-04-28 09:00 Wed"],
        )

    def test_a_number_before_m_counts_months_and_before_q_quarters(self):
        self.assertEqual(
            self.project("2m", stamp(2027, 1, 15, 9), date(2027, 1, 1),
                         date(2027, 6, 30)),
            ["2027-01-15 09:00 Fri", "2027-03-15 09:00 Mon", "2027-05-15 09:00 Sat"],
        )
        self.assertEqual(
            self.project("1q", stamp(2027, 1, 15, 9), date(2027, 1, 1),
                         date(2027, 6, 30)),
            ["2027-01-15 09:00 Fri", "2027-04-15 09:00 Thu"],
        )

    def test_yearly_and_1y_differ_across_a_leap_day(self):
        self.assertEqual(
            self.project("yearly", stamp(2027, 3, 1, 9), date(2027, 1, 1),
                         date(2028, 12, 31)),
            ["2027-03-01 09:00 Mon", "2028-03-01 09:00 Wed"],
        )
        self.assertEqual(
            self.project("1y", stamp(2027, 3, 1, 9), date(2027, 1, 1),
                         date(2028, 12, 31)),
            ["2027-03-01 09:00 Mon", "2028-02-29 09:00 Tue"],
        )
        self.assertEqual(
            self.project("yearly", stamp(2028, 2, 29, 9), date(2028, 1, 1),
                         date(2029, 12, 31)),
            ["2028-02-29 09:00 Tue", "2029-02-28 09:00 Wed"],
        )

    def test_weekdays_step_over_the_weekend(self):
        self.assertEqual(
            self.project("weekdays", stamp(2026, 9, 10, 8), date(2026, 9, 10),
                         date(2026, 9, 15)),
            ["2026-09-10 08:00 Thu", "2026-09-11 08:00 Fri",
             "2026-09-14 08:00 Mon", "2026-09-15 08:00 Tue"],
        )

    def test_an_old_series_is_walked_forward_to_the_window(self):
        found = self.project("daily", stamp(2000, 1, 1, 7), date(2026, 9, 7),
                             date(2026, 9, 8))
        self.assertEqual(found, ["2026-09-07 07:00 Mon", "2026-09-08 07:00 Tue"])

    def test_periods_it_cannot_follow_are_not_guessed_at(self):
        for recur in ("P1W", "3weeks", "hourly", "", None):
            with self.subTest(recur=recur):
                self.assertEqual(
                    self.project(recur, stamp(2026, 9, 2, 10), date(2026, 9, 1),
                                 date(2026, 9, 30)), [])

    def test_a_projection_is_bounded(self):
        with patch.object(app, "MAX_OCCURRENCES", 3):
            self.assertEqual(len(self.project("daily", stamp(2026, 9, 1, 7),
                                              date(2026, 9, 1), date(2026, 9, 30))), 3)

    def test_daylight_saving_moves_a_daily_but_not_a_monthly_series(self):
        with LocalZone("America/New_York"):
            self.assertEqual(
                self.project("daily", stamp(2026, 3, 7, 10), date(2026, 3, 7),
                             date(2026, 3, 8)),
                ["2026-03-07 10:00 Sat", "2026-03-08 11:00 Sun"],
            )
            self.assertEqual(
                self.project("monthly", stamp(2026, 2, 10, 10), date(2026, 2, 1),
                             date(2026, 3, 31)),
                ["2026-02-10 10:00 Tue", "2026-03-10 10:00 Tue"],
            )


class SeriesCollectionTests(unittest.TestCase):
    def setUp(self):
        self.zone = LocalZone("Asia/Seoul")
        self.zone.__enter__()
        self.addCleanup(self.zone.__exit__)

    def test_templates_are_series_and_occurrences_are_placed_by_due(self):
        occurrence = {
            "uuid": "44444444-4444-4444-8444-444444444444", "status": "pending",
            "description": "series", "recur": "weekly", "parent": SERIES,
            "imask": 0, "due": stamp(2026, 9, 7, 10),
            # Taskwarrior copies scheduled unchanged.
            "scheduled": stamp(2026, 8, 1, 9),
        }
        source = [template("weekly", stamp(2026, 9, 7, 10), mask="-"), occurrence]
        with patch.object(app, "export_tasks", return_value=source):
            result = app.collect((date(2026, 9, 6), date(2026, 9, 14)))
        self.assertEqual([s["uuid"] for s in result["series"]], [SERIES])
        drawn = [(t["uuid"][:8], t["due"], t["scheduled"], t["virtual"], t["series"])
                 for t in result["tasks"]]
        self.assertEqual(drawn, [
            ("44444444", "2026-09-07T10:00:00+09:00", None, False, SERIES),
            ("33333333", "2026-09-14T10:00:00+09:00", None, True, SERIES),
        ])
        self.assertEqual(result["tasks"][1]["status"], "pending")

    def test_an_unwindowed_read_projects_nothing(self):
        source = [template("daily", stamp(2026, 9, 7, 10))]
        with patch.object(app, "export_tasks", return_value=source):
            result = app.collect(None)
        self.assertEqual(result["tasks"], [])
        self.assertEqual(len(result["series"]), 1)


if __name__ == "__main__":
    unittest.main()
