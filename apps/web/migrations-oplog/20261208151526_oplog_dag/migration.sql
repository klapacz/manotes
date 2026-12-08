CREATE TABLE `branch_heads` (
	`branchId` TEXT NOT NULL,
	`opId` TEXT NOT NULL,
	`abandoned` INTEGER DEFAULT (0) NOT NULL,
	CONSTRAINT `branch_heads_pk` PRIMARY KEY(`branchId`, `opId`)
);
--> statement-breakpoint
CREATE TABLE `op_parents` (
	`opId` TEXT NOT NULL,
	`parentId` TEXT NOT NULL,
	CONSTRAINT `op_parents_pk` PRIMARY KEY(`opId`, `parentId`)
);
--> statement-breakpoint
CREATE TABLE `ops` (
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
DROP INDEX IF EXISTS `events_record_id_local_seq_idx`;--> statement-breakpoint
CREATE INDEX `op_parents_parent_idx` ON `op_parents` (`parentId`);--> statement-breakpoint
CREATE INDEX `ops_record_id_local_seq_idx` ON `ops` (`recordId`,`localSeq`);--> statement-breakpoint
CREATE INDEX `ops_branch_id_local_seq_idx` ON `ops` (`branchId`,`localSeq`);--> statement-breakpoint
DROP TABLE `events`;