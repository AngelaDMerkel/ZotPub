# Project workflow

- Use a dedicated Git branch and a separate worktree for each new chat. Give both a name that describes the work, such as `feat/library-themes`. Avoid including `codex` anywhere in the branch name unless the user requests it.
- Before creating a branch or worktree, show the base branch, proposed branch name, and worktree path together in a diagram or tree. Wait for the user's explicit approval of both the branch and the worktree.
- Make a semantic commit for each completed change. Use Conventional Commit subjects such as `feat: add a collection filter` or `fix: preserve attachment keys`.
- Keep discussions, plans, and design previews outside the repository.
- Before implementing each UI change, show a visual preview in the chat and get explicit approval for that design. Show the implemented result in a screenshot. If the design changes, present the revised preview for approval.
