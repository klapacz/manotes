CREATE TABLE `branches` (
	`name` TEXT PRIMARY KEY NOT NULL,
	`parent` TEXT NOT NULL,
	`baseLocalSeq` INTEGER NOT NULL
);
