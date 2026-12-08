---
description: Turn requirement tracing on for this project
---
The user wants this project traced with claude-trace. Call the `graph_get` tool of the `trace` MCP server now: its first
call creates the project's `.trace/` folder and from then on edits need a requirement the user approved in the Claude Trace
app. Then follow the rules shown at session start (or, if you did not get them, tell the user to restart the session). Do not
edit anything yet: ask the user what they want built. When you propose it (graph_create), the call waits for their approval
in the app and then tells you to build: never ask them to type "approve" here.
