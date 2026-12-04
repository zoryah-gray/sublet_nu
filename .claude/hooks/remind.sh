#!/bin/bash
cat <<'EOF'
Project context: SubletNU is in production with real student PII and a budget under $30 per month. CLAUDE.md and the relevant .claude/docs files define the rules. Code changes follow the branch, plan, explain-back and test workflow. The code-review plugin and a security-guidance diff pass run before any pull request. Any plugin or skill that touches AWS credentials needs the owner's approval first.
EOF
exit 0
