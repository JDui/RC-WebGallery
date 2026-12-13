from __future__ import annotations
from datetime import datetime, timedelta, timezone

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.interval import IntervalTrigger

from app.db import Database
from app.services.puller import PullManager
from app.services.site_syncer import SiteSyncManager
from app.services.xhs.scheduler import XhsRefreshScheduler


class SchedulerService:
    def __init__(self, db: Database, pull_manager: PullManager, site_syncer: SiteSyncManager) -> None:
        self.db = db
        self.pull_manager = pull_manager
        self.site_syncer = site_syncer
        self.scheduler = BackgroundScheduler(timezone="Asia/Shanghai")
        self.xhs = XhsRefreshScheduler(db, self.scheduler)

    def start(self) -> None:
        if not self.scheduler.running:
            self.scheduler.start()
        self.reload()

    def reload(self) -> None:
        settings = self.db.get_settings()
        self.scheduler.remove_all_jobs()
        cache = getattr(getattr(self.pull_manager, "storage", None), "immich_cache", None)
        if cache:
            self.scheduler.add_job(cache.sync.scan_tick, IntervalTrigger(seconds=5),
                                   id="immich-library-scan", replace_existing=True, max_instances=1, coalesce=True)
            self.scheduler.add_job(cache.sync.tick, IntervalTrigger(seconds=60),
                                   next_run_time=datetime.now(timezone.utc) + timedelta(seconds=30),
                                   id="immich-delta", replace_existing=True, max_instances=1, coalesce=True)
        self.scheduler.add_job(self.database_backup, IntervalTrigger(hours=24),
                               next_run_time=datetime.now(timezone.utc) + timedelta(minutes=5),
                               id='database-backup', replace_existing=True, max_instances=1)
        if settings.get("scheduler_enabled"):
            interval_hours = self._interval_hours(settings.get("scheduler_interval_hours", 12))
            self.scheduler.add_job(
                self.start_scheduled_pull,
                IntervalTrigger(hours=interval_hours),
                id="scheduled-pull",
                replace_existing=True,
            )
        if settings.get("site_scheduler_enabled"):
            site_interval_hours = self._interval_hours(settings.get("site_scheduler_interval_hours", 12))
            self.scheduler.add_job(
                self.start_scheduled_site_sync,
                IntervalTrigger(hours=site_interval_hours),
                id="scheduled-site-sync",
                replace_existing=True,
            )
        self.reload_xhs()

    def reload_xhs(self) -> None:
        self.xhs.reload()

    def database_backup(self):
        upgrade = getattr(self.pull_manager, 'data_upgrade', None)
        if upgrade and upgrade.blocked:
            return
        self.pull_manager.start_background_action(
            'database-backup', '备份数据库', self.db.backups.create, queue_rank=100,
        )

    def start_scheduled_pull(self) -> None:
        self.pull_manager.start_pull()

    def start_scheduled_site_sync(self) -> None:
        self.site_syncer.start_sync()

    def start_scheduled_sync(self) -> None:
        self.start_scheduled_pull()
        self.start_scheduled_site_sync()

    def _interval_hours(self, value: object) -> int:
        try:
            return max(int(value), 1)
        except (TypeError, ValueError):
            return 12

    def shutdown(self) -> None:
        if self.scheduler.running:
            self.scheduler.shutdown(wait=False)

    def suspend_for_maintenance(self) -> None:
        if self.scheduler.running:
            self.scheduler.shutdown(wait=True)
        # A stopped APScheduler executor cannot be restarted safely.
        self.scheduler = BackgroundScheduler(timezone="Asia/Shanghai")
        self.xhs.scheduler = self.scheduler
