import time
from pathlib import Path

from celery import Celery

app = Celery("config")
app.config_from_object("django.conf:settings", namespace="CELERY")
app.autodiscover_tasks()


@app.task
def add(left: int, right: int) -> int:
    return left + right


@app.task
def drain(marker: str) -> None:
    Path(f"/app/{marker}.started").touch()
    time.sleep(3)
    Path(f"/app/{marker}.done").write_text("done\n")
