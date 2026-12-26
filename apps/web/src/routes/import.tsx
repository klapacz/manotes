import { useAtom, useAtomSet, useAtomValue } from "../lib/atom-solid";
import { createFileRoute, Link, Navigate } from "@tanstack/solid-router";
import { Cause, Effect, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { Show, createMemo } from "solid-js";
import { GraphRegistryContract } from "@manotes/shared/graph-registry/contract";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button, buttonVariants } from "../components/ui/button";
import { AppForm, useAppForm, afterSubmit } from "../components/ui/form";
import { List, ListItem } from "../components/ui/list";
import { toast } from "../components/ui/sonner";
import { MatchAsyncResult, MatchTag } from "../lib";
import { GraphAccessRuntime } from "../lib/graph-access/runtime";
import { GraphBackupFile } from "../lib/graph-backup/file";
import { GraphAccessCommandsProvision } from "../lib/graph-access/commands/provision";
import type { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";

export const Route = createFileRoute("/import")({
  component: RouteComponent,
});

type DecodedBackup = {
  backup: GraphBackupSchema.Bundle;
  displayName: string;
};

const decodeBackupAtom = GraphAccessRuntime.atom.fn(
  Effect.fnUntraced(function* (file: File) {
    const backup = yield* GraphBackupFile.readBackupFile(file);

    return {
      backup,
      displayName: GraphBackupFile.getSuggestedGraphName({
        backup,
        fileName: file.name,
      }),
    } satisfies DecodedBackup;
  }),
);

function RouteComponent() {
  const decodeBackupResult = useAtomValue(() => decodeBackupAtom);

  const decodedBackup = createMemo(() => {
    const result = decodeBackupResult();

    return AsyncResult.isSuccess(result) ? result.value : null;
  });

  return (
    <main class="mx-auto flex w-full max-w-2xl flex-col gap-12 px-6 py-12">
      <header class="space-y-2">
        <h1 class="text-3xl tracking-tight font-title-serif">Import backup</h1>
        <p class="text-fg-subtle">Restore a backup as a new local graph.</p>
      </header>

      <Alert>
        <AlertDescription>
          Supports Sand, Dune and Dust backups. Dust backups include pending branches.
        </AlertDescription>
      </Alert>

      <Show when={decodedBackup()} fallback={<SelectBackupFileForm />} keyed>
        {(decodedBackup) => <ImportBackupForm decodedBackup={decodedBackup} />}
      </Show>
    </main>
  );
}

const SelectBackupFileFormSchema = Schema.Struct({
  file: Schema.File,
}).pipe(Schema.toStandardSchemaV1);

type SelectBackupFileFormValues = {
  file: File | null;
};

function SelectBackupFileForm() {
  const [decodeBackupResult, decodeBackup] = useAtom(() => decodeBackupAtom, { mode: "promise" });
  const defaultValues: SelectBackupFileFormValues = { file: null };

  const form = useAppForm(() => ({
    defaultValues,
    validators: [afterSubmit(SelectBackupFileFormSchema)],
    async onSubmit({ value }) {
      const decoded = Schema.decodeUnknownSync(SelectBackupFileFormSchema)(value);
      await decodeBackup(decoded.file);
    },
  }));

  return (
    <AppForm form={form} AppForm={form.AppForm}>
      <MatchAsyncResult
        when={decodeBackupResult()}
        onFailure={(result) => (
          <Alert variant="destructive" class="flex items-center justify-between gap-3">
            <AlertDescription>Invalid backup file.</AlertDescription>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => copyError(Cause.pretty(result().cause))}
            >
              Copy error
            </Button>
          </Alert>
        )}
      />

      <form.Field name="file">
        {(field) => (
          <field.FileField
            id="import-backup-file"
            label="Backup file"
            accept="application/json,.json"
          />
        )}
      </form.Field>

      <div class="flex flex-wrap gap-3">
        <form.SubmitButton>Decode backup</form.SubmitButton>
        <Link to="/" class={buttonVariants({ variant: "outline" })}>
          Cancel
        </Link>
      </div>
    </AppForm>
  );
}

const importBackupAtom = GraphAccessRuntime.atom.fn(
  Effect.fnUntraced(function* (decodedBackup: DecodedBackup) {
    const provision = yield* GraphAccessCommandsProvision.Service;

    return yield* provision.createLocal(decodedBackup);
  }),
);

const ImportBackupFormSchema = Schema.Struct({
  displayName: GraphRegistryContract.DisplayNameSchema,
}).pipe(Schema.toStandardSchemaV1);

function ImportBackupForm(props: { decodedBackup: DecodedBackup }) {
  const [importBackupResult, importBackup] = useAtom(() => importBackupAtom, { mode: "promise" });

  const setDecodedBackup = useAtomSet(() => decodeBackupAtom);

  const form = useAppForm(() => ({
    defaultValues: {
      displayName: props.decodedBackup.displayName,
    },
    validators: [afterSubmit(ImportBackupFormSchema)],
    async onSubmit({ value }) {
      await importBackup({
        backup: props.decodedBackup.backup,
        displayName: value.displayName,
      });
    },
  }));

  return (
    <AppForm form={form} AppForm={form.AppForm}>
      <MatchAsyncResult
        when={importBackupResult()}
        onSuccess={(graph) => <Navigate to="/$graph" params={{ graph: graph().localGraphId }} />}
        onError={(error) => (
          <Alert variant="destructive">
            <AlertDescription>
              <MatchTag
                when={error()}
                fallback="Failed to import backup."
                cases={{
                  "LocalRegistry.DisplayNameTakenError": () => {
                    return "A graph with that name already exists.";
                  },
                }}
              />
            </AlertDescription>
          </Alert>
        )}
        onDefect={() => (
          <Alert variant="destructive">
            <AlertDescription>Failed to import backup.</AlertDescription>
          </Alert>
        )}
      />

      <List>
        <ListItem class="grid gap-3 px-4 py-3 text-sm sm:grid-cols-2">
          <div>
            <span class="text-fg-subtle">Source graph</span>
            <p class="font-medium">
              {props.decodedBackup.backup.sourceGraphDisplayName || "Unknown"}
            </p>
          </div>
          <div>
            <span class="text-fg-subtle">Operations</span>
            <p class="font-medium">{props.decodedBackup.backup.ops.length}</p>
          </div>
        </ListItem>
      </List>

      <form.Field name="displayName">
        {(field) => <field.TextField label="Graph name" placeholder="Imported graph" />}
      </form.Field>

      <div class="flex flex-wrap gap-3">
        <form.SubmitButton>Import backup</form.SubmitButton>
        <Button variant="outline" type="button" onClick={() => setDecodedBackup(Atom.Reset)}>
          Choose another file
        </Button>
      </div>
    </AppForm>
  );
}

function copyError(value: string) {
  void navigator.clipboard.writeText(value).then(
    () => toast.success("Error copied"),
    () => toast.error("Unable to copy error"),
  );
}
