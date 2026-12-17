---
name: deploy
description: Release this plugin. Bumps the version in package.json, tags and pushes it, creates a GitHub release on Shaun-Z/paseo-agent-swarm, and checks that the tag installs. Use when the user says "发布", "发版", "release", or "deploy".
---

# Deploy paseo-agent-swarm

This repository is maintained independently. There is no Paseo registry listing, so a release is a tag plus a GitHub release; users install it with `paseo plugin add git:Shaun-Z/paseo-agent-swarm --ref v<version>`.

A release request authorizes every step below, including the push and the GitHub release. Stop and report instead of continuing when a check fails.

## 1. Preflight

All of these must hold; otherwise stop and report what is wrong:

- On `main`, the working tree is clean, and `git fetch` shows `main` equals `origin/main`.
- `npm run typecheck` and `npm test` pass.
- There are commits since the last tag (`git describe --tags --abbrev=0`). If there is no tag yet, this is the first release; use the whole history for the notes.
- `OVERVIEW.md` and `docs/limitations.md` still describe the shipped behaviour. If a commit since the last release changed behaviour that they describe, update them first and get the user's OK on the wording.
- For each newly supported Paseo version, check which usage sources refresh by hand (in Paseo's source, the built-in usage sources of the server). `READ_BY_ITSELF` in `shared/member-backup.ts` may name only accounts that Paseo reads again by itself.

## 2. Record the version

Use the bump level the user names (patch, minor, major). If they name none, use `patch`, and say so in the report.

```bash
npm version <level> --no-git-tag-version   # updates package.json and package-lock.json
git commit -am "Release v<version>"
git tag v<version>
git push origin main v<version>
```

`paseo-plugin.json` has no version field; do not add one.

## 3. GitHub release

Build the notes from the commit subjects since the previous tag (or the whole history for the first release):

```bash
git log --format='- %s' <previous>..v<version>~1
gh release create v<version> --repo Shaun-Z/paseo-agent-swarm --title "v<version>" --notes "<notes>"
```

## 4. Check the release installs

Never touch plugins on the production daemon (`~/.paseo`); see AGENTS.md. Install the tag under a throwaway id on the development daemon home, then remove it:

```bash
dev_home="$HOME/.paseo-dev"
paseo --home "$dev_home" daemon start
paseo --home "$dev_home" plugin add git:Shaun-Z/paseo-agent-swarm --ref v<version> --id paseo-agent-swarm-release-check
paseo --home "$dev_home" plugin ls      # must be "running" with no error
paseo --home "$dev_home" plugin remove paseo-agent-swarm-release-check
paseo --home "$dev_home" daemon stop
```

If it fails (for example the server runtime boundary rejecting an import), stop: the release is broken, so fix it and release the next patch.

## 5. Report

Report to the user:

- The version and tag.
- The GitHub release URL.
- The install-check result.
- Whether the bump level was the default.
