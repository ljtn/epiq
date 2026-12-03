---
title: Information sandboxing - the battle for our agents' minds
date: 2026-12-03
tags: ai, agents, security, sandboxing
cover_alt: A single date seed unwinds into a strand of DNA that grows into a date palm bearing fruit
---

_You wouldn't let your PO execute code on a prod server, would you? Yet anyone writing on the agent board is executing commands on the server by a superhuman proxy._

The fact that a lot of teams still don't have the infrastructure for sandboxing autonomous agents is worrisome. However, even sandboxed containers solve only half of the problem if agents are subject to information pollution, motivation-altering prompt injections and context poisoning. _Information sandboxing_, the containment of an instruction or idea, is now just as essential as traditional _access sandboxing_.

## The danger of bad ideas
A bad prompt may be camouflaged as a harmless general idea, rather than explicit instructions, and not materialize until later as a harmful instinct.

Notoriously hard to sanitize and contain, information can dwell latent for ages before it materializes. A curious example is the [Judean date palm](https://pmc.ncbi.nlm.nih.gov/articles/PMC7002127), whose seeds left in caves near the Dead Sea some 2,000 years ago kept the information in their cells through the fall of the Roman Empire, slept through the Middle Ages, waited out the industrial revolution and two world wars, and finally sprang to life in 2005, bearing fruit in 2021 after being pollinated by a tree from another ancient seed. While this is a beautiful example of a good seed bearing fruit far into the future, it also raises the notion that a poisoned note in an agent's memory or a stale ticket can sit just as quietly, and sprout in a session months, or years, later.

The implications of information are hard to foresee until materialized. Even a prompt written in good faith can be lethal, if unclear and implemented too literally. A thoughtless _"just nuke everything and start from scratch"_, in reference to the last commit, can have unsettling consequences depending on just how literally the agent interprets these instructions.

Bad ideas are hard to contain, hard to detect, and will probably outlive most of us. In the end, the quality of the information you feed your agents determines whether your factory is working for you, for itself, or for your enemy.

## Information hygiene

That being said, we can take precautions. One of them is to increase our information hygiene. The obvious first step is to separate the human information plane from the agent information plane.

For instance, the team issue tracker that your POs and external stakeholders and reporters operate on is almost certainly not a suitable control plane for agents to operate on. Instead we need an agentic control plane, operating in parallel with the human issue tracker. This gives us granular control of the information our agents interact with, and the exchange between the layers becomes deliberate.

![Cross-pollination between the planes should be deliberate human interactions.](./images/agent-plane.svg)

## Tickets with root access

Tickets on an agent board are similar to executables with root access. And while no one would let their PO execute commands on the production server, a fair number of teams seem to allow a PO's or a third-party reporter's Jira or Linear tickets to be executed by an agent proxy, unsupervised.

One such agent plane is [Epiq](https://epiq.sh), among others, such as [Beads](https://github.com/gastownhall/beads). Epiq is an issue tracker that persists state as an append-only log in your repo, as code, exposing tickets to agents via MCP tools. Living in the repo, it needs nothing but code access, which keeps access sandboxing simple too. And since every change is kept in the log, we can reconstruct and debug any dubious interaction via time travel, should something spiral.

## Fresh seeds

Information sandboxing is a best effort, but given the risk of camouflaged ideas compounding and poisoning the context over time, we'd be helped by resetting the context every once in a while. Ideally we would want to seed an agent with the minimum required background information for the task. In my setup I have a deterministic dispatcher spawning an agent per task, per swimlane. Something like a planner with read access, an implementer with write access and a reviewer with read access (the full setup, with all the security considerations going into it, is an article for another day). While cross-agent collaboration happens via ticket comments, each new agent is a fresh seed, with a default bias, and the risk of context corruption is confined to that single ticket.

## The board is the control plane
Dropping a ticket onto an autonomous agent tracker is the equivalent of writing and executing code on the server. Agents need a control plane with no clear path to communicate secrets to the outside, and limited paths for harmful ideas to enter, so that anything crossing between the planes is a deliberate human act.

We may not be able to entirely stop harmful information from entering an agent context, but with a combination of [rigorous access control](./repo-native-tooling-for-sandboxes), information sandboxing and fresh agent sessions, we can reduce the risk, and given the right tooling we can trace down and debug dubious agent interactions.

The battle for our agents' minds is on.

---

If this planted a seed, drop a comment below. I'd love to hear what grows.
