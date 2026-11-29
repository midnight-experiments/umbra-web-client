# The Midnight design system, as vendored

`tokens/*.css`, `styles.css` and `readme.md` are copied unchanged from the Midnight design system export
`midnight-design-system-fe1c88f7-fee7-48d5-b363-06d31227813e`. The export's component bundle (React) is not copied:
the wallet's page has no React, and writes the components' looks as CSS in `src/ui/style.css` from the bundle's
values (Button, Tabs, Card, Badge, Input, Select, Switch, Accordion, the logo mark).

`src/ui/style.css` imports the colour, type, spacing and effect tokens. It does not import `tokens/fonts.css`, which
loads Outfit from Google Fonts: the page serves the same family from its own origin (`@fontsource/outfit`, OFL-1.1) and
sets `--font-sans` and `--font-mono` to the system's values.
