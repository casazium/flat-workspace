-- Bucket storage for flat-workspace's own PowerSync service (powersync-app in docker-compose.yml; M2 PR 9a), apart
-- from the spike's: two services can't share one storage database.
CREATE DATABASE powersync_app_storage OWNER powersync_storage_user;
