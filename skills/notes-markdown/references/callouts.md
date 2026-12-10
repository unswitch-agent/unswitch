# Callouts Reference (Obsidian & Portable Fallback)

## Basic & Foldable Callouts (Obsidian)

```markdown
> [!note]
> Basic callout.

> [!info] Custom Title
> Callout with a custom title.

> [!faq]- Collapsed by default
> Hidden until expanded (`-` collapsed, `+` expanded).
```

## Nested Callouts

```markdown
> [!question] Outer callout
> > [!note] Inner callout
> > Nested content
```

## Built-in Callout Types

| Type | Aliases | Meaning |
|---|---|---|
| `note` | — | General note |
| `abstract` | `summary`, `tldr` | Executive summary |
| `info` | — | Informational context |
| `todo` | — | Action items |
| `tip` | `hint`, `important` | Key recommendation |
| `success` | `check`, `done` | Completed / positive outcome |
| `question` | `help`, `faq` | Open question / FAQ |
| `warning` | `caution`, `attention` | Caution / caveat |
| `failure` | `fail`, `missing` | Missing item / failed check |
| `danger` | `error` | High-risk alert |
| `bug` | — | Defect / issue |
| `example` | — | Worked example |
| `quote` | `cite` | Quotation / citation |

## Portable Fallback for Built-in Notes
When the user uses Built-in Notes instead of Obsidian, standard blockquotes with a bold label render cleanly in the visual editor:

```markdown
> **Warning:** Confirm totals before publishing.
```
