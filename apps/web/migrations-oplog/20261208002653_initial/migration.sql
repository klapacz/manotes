CREATE TABLE `events` (
	`localSeq` integer PRIMARY KEY AUTOINCREMENT,
	`recordId` TEXT NOT NULL,
	`payload` BLOB NOT NULL,
	`createdAt` TEXT NOT NULL,
	`id` TEXT NOT NULL UNIQUE,
	`commitSeq` INTEGER UNIQUE
);
--> statement-breakpoint
CREATE TABLE `recordings` (
	`path` TEXT PRIMARY KEY NOT NULL,
	`recordedAt` TEXT NOT NULL,
	`mimeType` TEXT NOT NULL,
	`durationMs` INTEGER,
	`state` TEXT NOT NULL,
	`recordId` TEXT NOT NULL,
	`intent` TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX `events_record_id_local_seq_idx` ON `events` (`recordId`,`localSeq`);