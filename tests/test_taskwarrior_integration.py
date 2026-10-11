"""Optional Taskwarrior tests with a disposable database."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import task_calendar as app


@unittest.skipUnless(app.TASK_BIN, "Taskwarrior is not installed")
class TaskwarriorIntegrationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="task-calendar-test-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        data = root / "data"
        data.mkdir()
        config = root / "taskrc"
        # Default config with no remind UDA.
        config.write_text("")
        environment = patch.dict(os.environ, {"TASKRC": str(config), "TASKDATA": str(data)})
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("TASK", None)

    def test_empty_reminder_preserves_created_and_edited_descriptions(self):
        app.run_task(app.add_args({"description": "one task", "remind": ""}), write=True)
        task, = app.export_tasks([])
        self.assertEqual(task["description"], "one task")
        app.run_task([task["uuid"], "modify", *app.field_args({
            "description": "renamed task", "remind": "",
        })], write=True)
        task, = app.export_tasks([])
        self.assertEqual(task["description"], "renamed task")

    def test_reminder_is_stored_exported_and_clearable_without_user_configuration(self):
        app.run_task(app.add_args({"description": "one task", "remind": "1d,30m"}),
                     write=True)
        task, = app.export_tasks([])
        self.assertEqual(task["description"], "one task")
        self.assertEqual(task["remind"], "1d,30m")
        self.assertEqual(app.collect()["backlog"][0]["remind"], "1d,30m")
        app.run_task([task["uuid"], "modify", *app.field_args({"remind": ""})],
                     write=True)
        task, = app.export_tasks([])
        self.assertEqual(task["description"], "one task")
        self.assertNotIn("remind", task)
