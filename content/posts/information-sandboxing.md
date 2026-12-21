---
title: Information sandboxing - the battle for our agents' minds
date: 2026-12-03
tags: ai, agents, security, sandboxing
cover_alt: A single date seed unwinds into a strand of DNA that grows into a date palm bearing fruit
---

_You wouldn't let your PO execute code on a prod server, would you? Yet anyone writing on the agent issue tracker is executing commands on the server by a superhuman proxy._

The fact that a lot of teams still don't have the infrastructure for sandboxing autonomous agents is worrisome. However, even sandboxed containers solve only half of the problem if agents are subject to information pollution, motivation-altering prompt injections and context poisoning. _Information sandboxing_, the containment of an instruction or idea, is now just as essential as traditional _access sandboxing_.

## The danger of bad ideas
A bad prompt may be camouflaged as a harmless general idea, rather than explicit instructions, and not materialize until later as a harmful instinct.

Notoriously hard to sanitize and contain, information can dwell latent for ages before it materializes. A curious example is the [Judean date palm](https://pmc.ncbi.nlm.nih.gov/articles/PMC7002127), whose seeds left in caves near the Dead Sea some 2,000 years ago kept the information in their cells through the fall of the Roman Empire, slept through the Middle Ages, waited out the industrial revolution and two world wars, and finally sprang to life in 2005, bearing fruit in 2021 after being pollinated by a tree from another ancient seed. While this is a beautiful example of a good seed bearing fruit far into the future, it raises the notion that information, being immaterial, can outlive and multiply beyond its physical form. In other words, a poisoned note in an agent's memory or a stale ticket can just sit quietly, and sprout in a session months, or years, later.

The implications of information are hard to foresee until materialized. Even a prompt written in good faith can be lethal, if unclear and implemented too literally. A thoughtless _"just nuke everything and start from scratch"_, in reference to the last commit, can have unsettling consequences depending on just how literally the agent interprets these instructions.

Additionally, information leaves a lasting impression on any consumer, an impression that cannot be erased without altering its consciousness, only countered. This is why we humans are careful with what kind of information our younglings absorb, and in case they do end up consuming something inappropriate, we make our best effort to disarm what they encountered by placing it in a larger moral and intellectual framework.

Bad ideas are difficult to contain or detect, and difficult to erase once introduced. In the end, the quality of the information you feed your agents determines whether your factory is working for you, for itself, or for your enemy.

## Information hygiene

That being said, we can take precautions. We ought to start thinking about information hygiene. The obvious first step is to separate the human information plane from the agent information plane. Again, there is a parallel to how humans protect younger minds from impressions they haven't built resilience to, via avoidance of exposure, and repair through counselling (counter-information).

As a practical example, in an agentic workflow the team issue tracker that your POs and external stakeholders and reporters operate on is almost certainly not a suitable control plane for agents to operate on. Instead we need an agentic control plane, operating separately from the human issue tracker.

This gives us granular control of the information our agents interact with, and the exchange between the layers becomes deliberate.

![Cross-pollination between the planes should be deliberate human interactions.](./images/agent-plane.svg)

## Tickets with root access

On an agent issue tracker, tickets are similar to executables with root access. And while no one would let their PO execute commands on the production server, a fair number of teams seem to allow a PO's or a third-party reporter's Jira or Linear tickets to be executed by an agent proxy, unsupervised.

In practice we can create this additional control plane with a repo-native issue tracker like [Epiq](https://epiq.sh) (or alternatives such as [Beads](https://github.com/gastownhall/beads)). Living in the repo, it needs nothing but code access, which keeps access sandboxing simple too. And since it's an append-only log, we can replay any dubious interaction via time travel, should something spiral. Most importantly, it keeps what agents read apart from the human tracker, where POs, stakeholders and outside reporters all write.

## Fresh seeds

Information sandboxing is a best effort, but given the risk of camouflaged ideas compounding and poisoning the context over time, we can either try to save our young agents' minds via counter-information, or just replace them altogether by resetting the context frequently.

In my setup a deterministic dispatcher spawns a new agent for every step of every ticket, with only the background that step needs. A ticket that moves from "Plan" to "Implement" to "Review" is handled by three agents: a planner with read access, an implementer with write access and a reviewer with read access. Each one starts from a clean context and has never seen another ticket (the full setup, and the security thinking behind it, is an article for another day). The agents collaborate through ticket comments, but each one is a fresh seed with a default bias, so any context corruption stays confined to that one ticket.

Fresh seeds are safer and cheaper than battling bad ideas with counter-arguments.

## Protecting minds with strategy and tooling
We may not be able to entirely stop harmful information from entering an agent context, but with a combination of [rigorous access control](./repo-native-tooling-for-sandboxes), information sandboxing and fresh agent sessions, we can reduce the risk, and given the right tooling we can trace down and debug dubious agent interactions.

The battle for our agents' minds is on.

---

If this planted a seed, drop a comment below.
