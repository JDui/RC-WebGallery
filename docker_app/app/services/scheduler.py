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
        # Apply a reduced retention limit promptly on upgrade, off the startup path.
        delay = timedelta(seconds=15) if self.db.backups.rotation_due() else timedelta(minutes=5)
        self.scheduler.add_job(self.database_backup, IntervalTrigger(hours=24),
                               next_run_time=datetime.now(timezone.utc) + delay,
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
                next_run_time=self._next_site_run(site_interval_hours),
                id="scheduled-site-sync",
                replace_existing=True,
            )
        self.reload_xhs()

    def _next_site_run(self, hours):
        # A new container or a settings reload must not restart a long interval.
        # A single-source manual refresh does not advance the whole site's clock.
        now = datetime.now(timezone.utc)
        interval = timedelta(hours=hours)
        with self.db.read_connect() as conn:
            row = conn.execute("""select created_at from task_runs
                where task_type='site-sync' and json_extract(
                    case when json_valid(details_json) then details_json else '{}' end,
                    '$.retry_action.source_id') is null order by id desc limit 1""").fetchone()
        if not row:
            return now + interval
        try:
            started = datetime.fromisoformat(row[0])
            if started.tzinfo is None or started > now:
                return now + interval
        except (ValueError, TypeError):
            return now + interval
        return max(now + timedelta(seconds=30), started + interval)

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
        if self.db.list_subscriptions(include_paused=False):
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
