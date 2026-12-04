#!/usr/bin/env python3
"""PostToolUse hook (Edit|Write): warn when a .claude/docs or .claude/skills file
changes without its counterpart.

Counterparts:
- A converted doc (.claude/docs/<stem>.md) must stay a one-line pointer to its skill.
- A project-owned skill (.claude/skills/<name>/) must have a doc pointer that names it,
  and its SKILL.md name must match its directory and its description must start "Use when".
- Vendored AWS skills (aws-*) must not be edited; they are checksummed.

PostToolUse cannot block (the tool already ran) and plain stdout does not reach Claude,
so a warning is returned as hookSpecificOutput.additionalContext with exit code 0.
Reads JSON on stdin; never raises, never blocks.
"""

import json
import os
import re
import sys

# converted doc stem -> project-owned skill directory name
CONVERTED = {
    'sql': 'sql-conventions',
    'migrations': 'migration-rules',
    'iac-review': 'iac-review',
    'security-review': 'subletnu-security-review',
    'data-validation': 'data-validation',
    'react-state': 'react-state-placement',
    'testing': 'testing-strategy',
}
SKILL_TO_DOC = {skill: stem for stem, skill in CONVERTED.items()}
VENDORED_PREFIX = 'aws-'


def read(path):
    """Return file text, or None if it cannot be read."""
    try:
        with open(path, encoding='utf-8') as f:
            return f.read()
    except OSError:
        return None


def check_doc_pointer(root, stem):
    """Warnings for an edited converted doc: it must remain a pointer, not a second copy."""
    skill = CONVERTED[stem]
    text = read(os.path.join(root, '.claude', 'docs', stem + '.md'))
    if text is None:
        return [f'.claude/docs/{stem}.md was removed but is still referenced by comments, ADRs and migrations; keep the one-line pointer to .claude/skills/{skill}/SKILL.md.']
    if len(text.strip().splitlines()) > 1 or f'.claude/skills/{skill}/SKILL.md' not in text:
        return [f'.claude/docs/{stem}.md is a pointer to the skill {skill}; it now holds other content. Put the rule in .claude/skills/{skill}/SKILL.md (single source of truth) and keep this file to one pointer line.']
    return []


def check_skill(root, skill):
    """Warnings for an edited project-owned skill: pointer doc exists, frontmatter is valid."""
    warnings = []
    stem = SKILL_TO_DOC[skill]
    pointer = read(os.path.join(root, '.claude', 'docs', stem + '.md'))
    if pointer is None or f'.claude/skills/{skill}/SKILL.md' not in pointer:
        warnings.append(f'Skill {skill} changed but its counterpart .claude/docs/{stem}.md is missing or does not point to it; restore the one-line pointer.')
    text = read(os.path.join(root, '.claude', 'skills', skill, 'SKILL.md'))
    if text is None:
        warnings.append(f'.claude/skills/{skill}/SKILL.md is missing; the pointer in .claude/docs/{stem}.md now dangles.')
        return warnings
    front = re.match(r'---\n(.*?)\n---\n', text, re.S)
    name = re.search(r'^name:\s*(\S+)\s*$', front.group(1), re.M) if front else None
    desc = re.search(r'^description:\s*(.+)$', front.group(1), re.M) if front else None
    if not name or name.group(1) != skill:
        warnings.append(f'.claude/skills/{skill}/SKILL.md frontmatter name must be "{skill}" to match its directory.')
    if not desc or not desc.group(1).strip().startswith('Use when') and not desc.group(1).strip().startswith('Use before'):
        warnings.append(f'.claude/skills/{skill}/SKILL.md description should be trigger-style ("Use when ...") so it loads on the right task.')
    return warnings


def collect_warnings(rel, root):
    """Map one edited project-relative path to a list of warning strings."""
    parts = rel.split('/')
    if len(parts) == 3 and parts[:2] == ['.claude', 'docs'] and parts[2].endswith('.md'):
        stem = parts[2][:-3]
        return check_doc_pointer(root, stem) if stem in CONVERTED else []
    if len(parts) >= 4 and parts[:2] == ['.claude', 'skills']:
        skill = parts[2]
        if skill in SKILL_TO_DOC:
            return check_skill(root, skill)
        if skill.startswith(VENDORED_PREFIX):
            return [f'.claude/skills/{skill} is a vendored AWS skill (see .claude/docs/skills-registry.md). Do not edit it in place: aws-vendored.sha256 will no longer verify. Revert, or refresh it via the registry procedure and regenerate the checksum.']
    return []


def main():
    """Read the hook payload from stdin and print additionalContext when there is a warning."""
    try:
        payload = json.load(sys.stdin)
        path = payload.get('tool_input', {}).get('file_path')
        root = os.environ.get('CLAUDE_PROJECT_DIR') or payload.get('cwd') or os.getcwd()
        if not path:
            return 0
        rel = os.path.relpath(os.path.realpath(path), os.path.realpath(root)).replace(os.sep, '/')
        if rel.startswith('..'):
            return 0
        warnings = collect_warnings(rel, os.path.realpath(root))
    except Exception:
        return 0
    if warnings:
        print(json.dumps({'hookSpecificOutput': {
            'hookEventName': 'PostToolUse',
            'additionalContext': 'Doc/skill counterpart warning: ' + ' '.join(warnings),
        }}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
