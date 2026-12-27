# Serenity Lint

The GitHub Action of [Serenity](https://github.com/serenitysz/serenity), an ultra fast linter for Go.

```yaml
name: Lint

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  serenity:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: serenitysz/action@v0
```

It installs a release of Serenity and runs `serenity check ./...`. You get the report in the log, annotations on the
lines of the pull request, and a table with every issue in the page of the run. The step fails when `serenity` does.

It works on Linux, macOS and Windows, on amd64 and arm64, and in containers. It needs no token, and neither Go nor Node.

> [!NOTE]
> Serenity has only test versions for now: the rules, the config and the output can still change.

## Inputs

| Input               | Default       |                                                                                      |
| ------------------- | ------------- | ------------------------------------------------------------------------------------ |
| `version`           |               | The version of Serenity, such as `0.1.0`, or `latest`. See [Version](#version).      |
| `args`              | `check ./...` | The arguments of `serenity`. No shell reads them, and quotes keep spaces.            |
| `only-new`          | `false`       | Report only the issues that a change adds. See [Only new issues](#only-new-issues).  |
| `working-directory` | `.`           | The folder to run `serenity` in, from the root of the repository.                    |
| `install-only`      | `false`       | Install `serenity` for the next steps, and do not run it.                            |
| `cache`             | `false`       | Keep the results of `serenity` for the next runs. See [Cache](#cache).               |

The output `version` is the version of Serenity that was installed.

## Only new issues

In a project that already has issues, start with the ones that a change adds. Only they are in the report, and only they
fail the step:

```yaml
- uses: actions/checkout@v7
- uses: serenitysz/action@v0
  with:
    only-new: true
```

An issue is new when the code before the change did not have it. What that code is depends on the event:

| Event                                               | The code before the change                                 |
| --------------------------------------------------- | ---------------------------------------------------------- |
| `pull_request`                                      | the branch that the pull request goes into                 |
| `merge_group`                                       | what the queue has before it                               |
| `push` to the default branch, or to a protected one | the commit before the push                                 |
| `push` to another branch, or of a tag               | the default branch, or `git.base` of `serenity.json`       |
| another one, such as `schedule`                     | nothing: the report has all the issues                     |

The action gets the history that it needs, so `actions/checkout` stays as it is. Only a private repository with
`persist-credentials: false` also needs `fetch-depth: 0`.

This needs git, and Serenity 0.1.0-alpha.2 or newer.

## Version

Without the `version` input, the action uses the one of your project, so that everybody gets the same issues. It takes the
first of these that has a version, in the working directory or in a folder above it:

1. `go.mod`, if you have Serenity as a tool: `go get -tool github.com/serenitysz/serenity@v0.1.0-alpha.2`
2. the `$schema` of `serenity.json`, which `serenity init` writes
3. the latest release, with a warning, since a new one can find new issues

It checks the archive against the checksums of the release. To see where an archive was built, use
`gh attestation verify serenity_linux_amd64.tar.gz -R serenitysz/serenity`.

`serenitysz/action@v0` gets fixes and new features of the action. To choose when it changes, use a commit:
`serenitysz/action@<sha> # v0.1.0`.

## Examples

Run other commands:

```yaml
- uses: serenitysz/action@v0
  with:
    install-only: true
- run: serenity check --fail-on error ./...
```

Send the issues to GitHub code scanning:

```yaml
permissions:
  contents: read
  security-events: write

steps:
  - uses: actions/checkout@v7
  - uses: serenitysz/action@v0
    with:
      args: check --fail-on never -f sarif=serenity.sarif ./...
  - uses: github/codeql-action/upload-sarif@v4
    with:
      sarif_file: serenity.sarif
      category: serenity
```

## Cache

Leave it off, unless a check takes more than two seconds. Getting the results of the last run from GitHub takes 0.3 to
0.6 seconds, saving the new ones takes as much again, and most repositories are checked in less than that.

## License

[Apache-2.0](LICENSE)
