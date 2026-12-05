---
name: dshana-dev-loop
description: "How to change the DSHana App's own source and verify it: the repo's build/test/package/install commands, and which files are generated (edit the source, not the output). Read before editing code in the DSHana repository, or when a change needs to be installed and verified on the real machine."
---

# DSHana — the development loop

This manual is for **working on this repository**. It is not shipped inside the App package: the manual for *using* the tool is `skills/dshana/SKILL.md` (which ships), and the manual for *installing* a release is `dshana-install-skill/SKILL.md` (which also ships in the repo but not in the package).

Everything here runs from the repository root.

## Tools (do not hand-roll temporary scripts)

| What you want | Command |
|---|---|
| Install a local package into the host (uninstall → submit staging → confirm → wait for ready; cross-platform) | `pnpm run install:local -- --zip releases/<package>.zip` |
| Inspect the **installed** tree (preflight: dependencies in place + DSH located + artifacts present) | `pnpm run smoke:packed -- --preflight` |
| The same without `--preflight`: a full boot through to a relay answer | `pnpm run smoke:packed` |
| Inspect the host capability surface: which bus verbs an App may call, which event names it may not (the published SDK contract); where a literal appears in the host bundle | `pnpm run probe:host [-- --look models-changed]` |

The verification chain that matters, in order: `check:type` → `node --test tests/` → `derive:check` → `package:<target>` → `install:local` → `smoke:packed`. Passing in the repo tree does not mean passing in the installed tree — the 0.1.6 profile-boot was the one that only failed in the installed tree (hashed artifacts were compressed and every export name was gone). Run `smoke:packed` after upgrading DSH or reinstalling a package.

## Build chain: which bundler compiles what

Every bundler in this repo is rolldown. swc appears only as a decorator transpiler inside the
integrations server half, and upstream `@deepseek-ai/*` ships prebuilt by its own toolchain, not
ours. Config keys are rolldown's: `treeshake` / `preserveEntrySignatures` / chunk naming /
`external` / `transform.define`.

| What | Bundler | Config |
|---|---|---|
| App body (`bin/app.mjs`, `bin/dsh.mjs`, `bin/port-probe.mjs`) | rolldown | `packages/app/src/rolldown.config.mts` |
| cordis service half (`packages/dsh/*/index.js`) | rolldown | `packages/app/src/cordis/service-config.mts` |
| cordis client half (`client.js`) | rolldown | `packages/app/src/cordis/client-config.mts` |
| Card UI (`ui/*.js`, `ui/*.css`) | rolldown + lightningcss | `packages/ui/src/rolldown.config.mts` |
| integrations overlay, client half | rolldown | `scripts/integrations/build.mts` |
| integrations overlay, server half | rolldown + swc | `packages/app/src/cordis/server-config.mts` |
| Upstream `@deepseek-ai/*` | its own toolchain (shipped prebuilt) | not ours |

**The integrations server half keeps swc for one cell only.** The integrations server half
re-bundles upstream api packages whose source carries **standard (Stage 3) decorators**
(`@Remote('list')` on class methods, read as `(value, context)`). oxc lowers legacy decorators only;
the standard form is still unimplemented (`oxc-project/oxc#9170`), and rolldown emits it verbatim,
which makes Node fail at parse time with `Invalid or unexpected token`. So rolldown bundles and a
swc transform plugin lowers the decorators (`legacyDecorator: false`, `decoratorVersion: "2022-03"`).
`@swc/core` stays in devDependencies for that plugin; there is no second bundler to configure.

App-domain chunks: only entry names are fixed (`bin/[name].mjs`); shared chunks carry a hash
(`bin/[name]-[hash].mjs`). The host caches by entry path, and chunks are referenced by import
statement, so a hash in a chunk name costs nothing — do not add one to entry names.

## Generated files

Some files are generated; edit the source, not the output.

- `skills/dshana/references/parameters.md` — the tool's parameter reference, from the zod definition in `packages/tools/src/`. Regenerate with `node scripts/derive/index.mts skill-params`.
- `THIRD_PARTY_NOTICES.md`, `packages/app/src/manifest.json`, `packages/dsh/*/package.json`, `integrations/tsconfig.paths.json` — all derived; see the task table at the top of `scripts/derive/index.mts` for each one's source.

The `derive:check` gate fails on drift, and `prepackage` runs `derive` before `build`, so a package never ships a stale generated file. `NOTICE` is **not** derived: it is our own licence statement and is hand-maintained (only the repo URL in it can drift).

## Two surfaces, two readers

- `skills/dshana/` is **shipped** (copied into the package by `build:app`) and read by an agent that *calls* the tool. Its content must be about using `dshana`, not about changing it.
- `.agents/skills/` is **repo-only** (never copied into the package) and read by a collaborator working on the source. This manual lives here.

Keeping the split honest matters: content that only a collaborator needs must not spend the calling agent's context on every trigger, and content a caller needs must not end up somewhere the package does not carry.
