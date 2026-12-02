# Security

Report a vulnerability privately, through
[Report a vulnerability](https://github.com/wawe-inc/cel/security/advisories/new)
on the repository's Security tab, and not in an issue or a pull request. Say
what is affected, how it is reached, and the version or commit it was found on.

A vulnerability here is an expression or a bytecode that, in an `Environment`
with a cost limit and without `matches`, reads what its activation does not
hold as its own, runs past `maxCost`, or takes the process down.

A fix lands on `main`, with the change named in its commit.
