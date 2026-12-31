# GitHub issue links

## Sub-features

Link tasks to existing GitHub issues without contacting GitHub. Links synchronize
with the board like any other task field.

## How to get to it (user POV)

Run `pardner up` on the client's computer and open a task: links are in its
**GitHub issues** section. From the CLI, `pardner issue link TASK owner/repo#N`
and `pardner issue unlink TASK owner/repo#N --revisions JSON`.

## Driving it with the service and CLI

`node --test test/issue-links.test.js test/pardner-cli-issues.test.js` covers issue
links through the API, two merged replicas and the CLI. In the browser, a task's
**Link GitHub issue** field adds one.
