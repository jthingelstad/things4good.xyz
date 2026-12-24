# Images

Drop image files in this folder. Eleventy copies it straight through, so a file
saved here as `candle-hero.jpg` is served at `/images/candle-hero.jpg`.

## Share-card photos

`cards/` holds one photo per page card, already cut to 1200 x 562 (the photo
area above the card's band), served from `/images/cards/` and fetched only by
cards.thingelstad.com. A page names its photo in its `card` front matter
(AGENTS.md, "Share cards").

## Photos on the pages

Every photo the pages show is a file here; the striped placeholders are gone.
`logos/` holds the causes' logos and `family/` the makers' portraits. An image
that keeps a fixed shape takes the `.ph` class, which sets the aspect ratio and
rounded corners (`src/maker-night.njk` has an example).
