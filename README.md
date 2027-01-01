# Tango

Tango (単語, "word") is a personal Japanese study app: flashcards scheduled the way Anki schedules them, plus short Japanese videos and
audiobooks that feed new cards back into the deck. It is for one person, runs on that person's own Cloudflare account, and is meant to
be looked after by their AI agent.

**To set it up, open your coding agent in this folder and say: "Read SETUP.md and set up Tango for me."** It runs on your own
computer first, without any account or key.

## What is in it

- **Flashcards.** FSRS-6 with Anki's own rules for steps, fuzz and day rollover. Sentence cards with audio, pitch accent, a Japanese
  explanation and English. Pass/Fail or four buttons, undo, flags, keyboard and tap zones, statistics, an Anki importer.
- **Shadow.** Record yourself right after the sentence, compare the two, keep the takes.
- **Watch (見る).** Japanese videos that stop to prepare you for what comes next, with furigana, English on demand, a word card
  for every word, a quiz, and cards to save at the end.
- **Listen (聴く).** Audiobooks and podcasts with a transcript that follows the voice. Tap a word for its meaning and make a card of it.
  Passive replays what you have already understood.
- **Notes for the AI.** Leave a note on a bad card while reviewing. It waits, out of sight, until your agent has fixed it.
- **An MCP server** with some 70 tools, through which the agent makes cards, repairs them, publishes videos and reads what you did.
- **The agent's side**: a sentence-mining skill (`.claude/skills/`) and the video and podcast pipelines (`pipeline/`).

It installs on an iPhone as a home-screen app, with downloads and lock-screen controls for Listen.

## Where things are

| | |
|---|---|
| `SETUP.md` | setting it up, written for an agent |
| `docs/ARCHITECTURE.md` | how it works, and why the scheduler is the way it is |
| `docs/MCP.md` | connecting an agent, and every tool |
| `docs/IPHONE.md` | the iPhone app |
| `import/README.md` | bringing over an Anki collection |
| `AGENTS.md` | working on the code |

## Good to know

- This is a **one-time snapshot** of an app built for its author's own studies. It is not maintained, and issues may go unanswered.
  Fork it and make it yours.
- There are no accounts: one password, one learner.
- The sample cards, and the clips in the tests, were written for this repo and are read by a synthetic voice.
- You bring your own audio, video and books. Having the right to copy them, and keeping to the terms of the services you connect,
  is up to you.

## Licence

MIT, © 2027 Ray Amjad. Some data files keep their own licences: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
