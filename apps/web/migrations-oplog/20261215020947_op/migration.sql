CREATE TABLE `op_parent` (
	`opId` TEXT NOT NULL,
	`parentId` TEXT NOT NULL,
	CONSTRAINT `op_parent_pk` PRIMARY KEY(`opId`, `parentId`),
	CONSTRAINT `fk_op_parent_opId_op_id_fk` FOREIGN KEY (`opId`) REFERENCES `op`(`id`),
	CONSTRAINT `fk_op_parent_parentId_op_id_fk` FOREIGN KEY (`parentId`) REFERENCES `op`(`id`)
);
--> statement-breakpoint
ALTER TABLE `events` RENAME TO `op`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TEMP TABLE `__new_op__sequence` AS SELECT seq FROM sqlite_sequence WHERE name = 'op';--> statement-breakpoint
CREATE TABLE `__new_op` (
	`localSeq` integer PRIMARY KEY AUTOINCREMENT,
	`id` TEXT NOT NULL UNIQUE,
	`commitSeq` INTEGER UNIQUE,
	`branchId` TEXT NOT NULL,
	`_tag` TEXT NOT NULL,
	`recordId` TEXT,
	`payload` BLOB,
	`createdAt` TEXT NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_op` (`localSeq`, `id`, `commitSeq`, `branchId`, `_tag`, `recordId`, `payload`, `createdAt`)
SELECT `localSeq`, `id`, `commitSeq`, 'main', 'edit', `recordId`, `payload`, `createdAt` FROM `op`;--> statement-breakpoint
DROP TABLE `op`;--> statement-breakpoint
ALTER TABLE `__new_op` RENAME TO `op`;--> statement-breakpoint
INSERT INTO sqlite_sequence (name, seq) SELECT 'op', seq FROM `__new_op__sequence` WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'op');--> statement-breakpoint
UPDATE sqlite_sequence SET seq = max(seq, coalesce((SELECT max(seq) FROM `__new_op__sequence`), seq)) WHERE name = 'op';--> statement-breakpoint
DROP TABLE `__new_op__sequence`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX IF EXISTS `events_record_id_local_seq_idx`;--> statement-breakpoint
CREATE INDEX `op_record_id_local_seq_idx` ON `op` (`recordId`,`localSeq`);--> statement-breakpoint
CREATE INDEX `op_branch_id_local_seq_idx` ON `op` (`branchId`,`localSeq`);--> statement-breakpoint
CREATE INDEX `op_parent_parent_id_idx` ON `op_parent` (`parentId`);
