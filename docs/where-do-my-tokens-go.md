# Where Do My Tokens Go?

Coding agents bill for every token they read and write.
Most of those tokens are not your questions or the agent's final answer.

## What Is Context?

Context is the folder of notes the model reads before each reply.
It holds your rules file, your earlier messages, every file the agent opened, and every command output.

## Why Do Long Sessions Use the Most Tokens?

The model has no memory between steps.
So on every single turn, the client sends the entire conversation again from the start.

- **Step 1** sends your rules and your first message.
- **Step 10** sends those same messages again, plus every file read and edit so far.
- **Step 50** sends all 50 steps again before reading one new line.

That is why starting a fresh chat when you switch tasks cuts token use so quickly.

## What Each Coach Tip Means

In Coach mode, Burnoff watches silently and shows one short tip at a time, only to you.
It never stops the agent or adds extra text to the agent's context.

| Tip topic | What happened | What to do next |
| --- | --- | --- |
| Large file read | The agent read a whole file instead of a small section. | Ask it to read only the function or lines you need. |
| Long command output | A test or build command printed thousands of lines into context. | Ask for only the errors or the last 50 lines. |
| Command failing repeatedly | The same command failed several times in a row. | Tell the agent to stop and try another way. |
| Repeated edits | The agent edited the same file many times in a few minutes. | Ask it to explain its plan before the next edit. |
| Full-file rewrite | The agent rewrote an entire file to change a small part. | Ask it to edit only the lines that change. |
| File read several times | The agent opened the same full file three or more times. | Ask it to read only the part it needs. |
| Long conversation | Your session crossed half its context window or 100 steps. | Start a new session when the task changes. |
| Daily token budget updates | You passed 50%, 80%, or 100% of your optional daily budget. | Switch to a smaller model for simple tasks with `/model`. |

## Do I Need a Retrieval Pipeline to Save Tokens?

Short sessions and targeted file reads handle most everyday token waste without extra tools.
You only need a separate retrieval pipeline when working across a massive codebase where single-file search falls short.
