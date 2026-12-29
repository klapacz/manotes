CREATE TABLE `file_sync_checkpoint` (
	`id` INTEGER PRIMARY KEY,
	`lastDownloadedLocalSeq` INTEGER NOT NULL
);
