# Proposed change to MAINTAINER.md, section 4

**Status: proposed. Not applied.** Only the owner can accept it (MAINTAINER.md, section 5).

## The current text

Item 4 of the constitution says:

> 4. **Credential-gated acts stay human.** npm/PyPI publishes, production
>    database mutations, billing, and OAuth/infra credentials are Wes's;
>    the maintainer prepares, verifies, and requests.

## The proposed text

> 4. **Credential-gated acts stay human.** Production database mutations,
>    billing, OAuth/infra credentials, the registration of trusted publishers,
>    the `RELEASE_ON_MERGE` switch, and any manual publish are Wes's; the
>    maintainer prepares, verifies, and requests. While Wes has the switch on,
>    the release workflow may publish to npm, PyPI and the MCP Registry by
>    itself, only from a verified release commit made from main, and only
>    through trusted publishing, with no registry credential held by a person
>    or an agent. The maintainer never turns the switch on, starts a publish by
>    hand, pushes a release tag, or weakens the verification to make a release
>    pass.

## Why

- The rule exists so that no agent holds the power to put arbitrary code on a registry. Trusted publishing removes the credential: the registry accepts the named workflow, and there is no saved token.
- The workflow publishes only what it can rebuild, byte for byte, from a commit on main. [How releases work](how-releases-work.md) explains what this check proves.
- The owner keeps control with one switch and can turn it off at any time.

## What stays human

- registering or changing trusted publishers on npm and PyPI
- turning the switch on or off
- any manual publish, including the **Run workflow** button
- production database mutations
- billing
- OAuth and infrastructure credentials

## What the workflow may do once the switch is on

It may publish from a verified release commit through trusted publishing (OIDC). Nothing else changes.

## What to weigh before accepting

- **A merge becomes a publish.** With the switch on, any commit that reaches main and passes CI is published with no further human step. That includes commits the maintainer agent merges.
- **The rule on the maintainer is a promise, not a lock.** An agent that works with write access to the repository may be technically able to start a workflow or push a tag. The check itself is read from the tag or branch being run, so write access is also enough to change it. A GitHub rule that limits who can create release tags, and a required reviewer on the `pypi` environment, would add a technical limit. A required reviewer also adds a click to each PyPI publish. The npm jobs have no environment today.

## If you accept

Ask for the change, or make it yourself, as a commit that touches only `MAINTAINER.md`. Then set the repository variable `RELEASE_ON_MERGE` to `true`.

## If you decline, or until you decide

The switch stays off. The maintainer agent only prepares and requests, as it does today, and the owner publishes with one click.
