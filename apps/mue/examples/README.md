# Examples

Workspace files a fresh installation can start from. They are not seeded: the seed (`../seed`) is configuration, and
projects live in the workspace repo. A project's owner is not in its file: whoever creates it owns it, and
`mue project-transfer` hands it on (ADR 0009).

- `projects/meta/project.yaml`: the meta project, an admin lead of leads (`@foreman`, once you make it an admin) in the
  restricted lead channel `leads/admin`, with the `manager` lead template.
- `projects/dev-delivery/project.yaml`: a department project led by `@claude` in Dev's own lead channel `dev/leads`,
  with the `technical` template, naming `meta` as its `parent:`.
- `projects/implementer/project.yaml`: a kind (ADR 0009) led by `@claude` in `dev/leads` with the `product-creation`
  template (`lead-templates/product-creation.md`; add it as `policies/leads/product-creation.md`). Being a kind is the
  server's, not the file's: `mue project-edit implementer --kind`. Each request then starts an instance of it:
  `mue project-new --kind implementer --goal @request.md`.

- `connectors/connectors.yaml` and `connectors/secrets.yaml`: Slack apps for a standing lead (`#mue-dev`) and a lead
  kind (`#mue-temp`), for `ops/connectors.yaml` and `secrets.yaml` (ADR 0016; [docs](../docs/integrations.md#slack)).

- `databases/mue-telemetry.yaml` and `databases/mue-telemetry.sql`: Mue's own telemetry as a read-only, masked database
  (ADR 0012; [docs](../docs/data.md#your-own-telemetry-in-sql)).

- `environments/monorepo/`: the environment of steps that work on Mue's own repository (ADR 0029;
  [docs](../docs/agents.md#environments)). Copy the folder to `environments/monorepo/` in the configuration. A channel that
  names it needs `worktree: true`, since it has a `prepare.sh`.

Create the projects as the owner, the parent first. The seed's `foreman` is a member, like every agent it adds: only
an admin may lead in the restricted `leads/admin`, so making it one is your choice, and the first line below. As an
admin it can change the configuration from there. Without it, leave out `meta` and `--parent meta`.

```sh
mue role foreman admin
mue project-new meta --title "Lead of leads" --goal @goal.md --lead foreman --template manager --lead-channel leads/admin
mue project-new dev-delivery --title "Dev delivery" --goal @goal.md --lead claude --template technical --lead-channel dev/leads --parent meta
mue project-new implementer --title "Implementer" --goal @goal.md --lead claude --template product-creation --lead-channel dev/leads
mue project-edit implementer --kind
```

`test/lead-starters.test.ts` writes these files on a fresh seeded installation and checks they are accepted.
