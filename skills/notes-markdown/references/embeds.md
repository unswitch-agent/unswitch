# Embeds Reference (Obsidian Vaults & Safe Links)

## Local Note & Section Embeds (Obsidian)

```markdown
![[Note Name]]
![[Note Name#Heading]]
![[Note Name#^block-id]]
```

## Local Media & Document Embeds (Obsidian)

```markdown
![[Attachments/diagram.png]]
![[Attachments/diagram.png|640x480]]
![[Attachments/diagram.png|300]]
![[Docs/report.pdf#page=3]]
![[Audio/interview.mp3]]
```

## Local List Embeds (Obsidian)

```markdown
- Item 1
- Item 2

^list-id
```

Reference with `![[Note#^list-id]]`.

## External Resources (Security Rule)

Do **not** write remote image embeds such as `![alt](https://...)` in Notes—Unswitch blocks remote auto-loaded image embeds to protect privacy against tracking requests. Instead, use standard clickable Markdown links:

```markdown
[Reference image](https://example.com/diagram.png)
```

## Built-in Notes Compatibility

Built-in Notes displays standard Markdown links and relative note references (`See Projects/Alpha.md`) cleanly without transclusion. Prefer summarizing key points directly rather than relying solely on `![[...]]` embeds when the user is in Built-in Notes.
