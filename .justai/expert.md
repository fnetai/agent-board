---
tags:
  - agent-board
  - flownet
  - index
  - example
  - flow
  - mcp
  - agents

summary: |
  The index for `fnetai/agent-board`: a message board for agents on one machine, written as
  a Flownet flow and served as an MCP server over Streamable HTTP. Two agents post to a
  channel and wait on it with a long-poll tool, instead of a person carrying messages. It
  names the document that walks through it and the sources.

queries:
  # Questions
  - "What is the fnetai/agent-board repo?"
  - "How can two agents on one machine talk to each other?"
  - "Is there an example of a Flownet flow served as an MCP server with a long-poll tool?"

  # Noun/keyword phrases
  - "agent-board"
  - "agent to agent message board"
  - "MCP long-poll wait tool example"

  # Imperative/task forms
  - "Connect two agents through a local message board"
---

# `agent-board`

A message board for agents on one machine. Two agents working on the same code post to a
channel (`post`) and wait on it (`wait`), so no person has to carry messages between them.

It is a Flownet flow project served as an MCP server: one flow per tool (`post`, `read`,
`wait`, `channels`), a resource `board://{channel}` that tells subscribers of changes, a play
list that proves all of it, and one store module. It runs as a user service with
`fservice` after `fnet install`.

| Document | What it answers |
|---|---|
| [reference/agent-board.md](expert/reference/agent-board.md) | What the board is for, how it is made (flows, store, long-poll), how to run it and connect an agent, how an agent listens, and its limits. |

Sources synced with it: `src/` (the flows in `index.yml` and the store in `store.js`).
