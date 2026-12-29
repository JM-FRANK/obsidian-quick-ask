# ADR 0028 — Stable request prefixes across reasoning effort changes

**Status:** Accepted · Extends [ADR 0017](0017-snapshot-request-reasoning-and-search-controls.md)\
**First recorded:** 2026-12-09 · Opt-in policy added 2026-12-14 · Always on in 1.2 since 2026-12-29\
**Scope:** Quick Ask 1.1.1 and later, supported GPT-6 models on the official OpenAI Responses endpoint

## Context

A question captures its reasoning effort when it is sent. Changing the
request-level `reasoning.effort` for a follow-up can change the beginning
of an otherwise reusable request. In a long conversation that prefix
can include an entire paper and many earlier turns.

In a four-turn GPT-6.2 Sol conversation, Quick Ask kept the top-level
effort at High and sent changes as `configuration_update` items. With
High, Low, Low and High selected in turn, the provider reported 0, 3,052,
3,147 and 3,224 cached input tokens. The provider reused input on both
turns where the effort changed.

## Decision

Send every effort change as an update in 1.2, with no setting. An update
is only written when a question is sent, and sending a question already
upgrades the session to the 1.2 format
([ADR 0026](0026-store-sessions-as-a-neutral-event-log.md)). 1.1.1 to
1.1.3 open such a session read-only, and 1.1.0 should not be used with
one anyway. A setting would protect nothing more.

In 1.1.x, change the effort on the request itself by default. Because
Quick Ask 1.1.0 cannot replay an effort update across a connection switch,
require explicit consent to enable updates. Once enabled, the setting
stays on. 1.2 neither reads nor removes the saved setting, so it still
applies after a return to 1.1.x.

When sending updates, reuse the last accepted turn's request-level effort
when the model and endpoint still match and the level remains available.
Record that value separately from the selected effort. The last update
in the history sent to this connection overrides the request-level value.
If the resulting effort differs from the selection, append a new
`configuration_update` before the next user message and replay it in place.

Ignore updates belonging to other connections ([ADR 0027](0027-project-history-for-the-target-connection.md)).
In 1.1.x, if the active history still carries this connection's update
after a settings reset, continue using updates so the old value cannot override
the new choice.

## Consequences

A summary can replace the part of history containing the last update.
If the selected effort still differs from the request-level value, the
next question reintroduces the update.

The provider decides whether to reuse the prefix. In 1.1.x, the
compatibility cost begins when Quick Ask writes an update to the log. On
rollback to 1.1.0, that session can no longer switch connections. If the log already records
a connection switch after the update, 1.1.0 cannot open the session.
Reinstalling 1.1.1 restores access.
