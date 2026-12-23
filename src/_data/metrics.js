// Computed metrics — the single derived layer for the whole site.
// Everything here is calculated from:
//   _data/events.json and saleStats.json, written from the family's Grist document by `npm run data`
//     (each year's total, channels and non-profits; each year's order statistics)
//   _data/site.json   (global config: price, candle constants, tightest race)
// Templates read `metrics.*` and never hardcode totals/growth/heights.
// Eleventy exposes this file's export as the `metrics` global (filename = key).

const data = require("./events.json");
const site = require("./site.json");
const saleStats = require("./saleStats.json");
const causes = require("./causes.json");

const fmt = (n) => n.toLocaleString("en-US");
const round1 = (n) => Math.round(n * 10) / 10; // one decimal place
const round10 = (n) => Math.round(n / 10) * 10; // nearest ten
const pct = (n) => (n === null || n === undefined ? "" : n.toFixed(1) + "%");
// Growth with its sign: +4.2% or −8.7% (a real minus), never "+-".
const signedPct = (n) => (n === null ? "start" : (n < 0 ? "−" + pct(-n) : "+" + pct(n)));

module.exports = (() => {
  const events = data.events;
  const candleSaleEvents = events
    .filter((e) => e.kind === "candle-sale")
    .sort((a, b) => a.year - b.year);
  const specialEvents = events.filter((e) => e.kind === "special-event");
  // The year is the unit (Jamie, 2026-12-23): a year's non-profits share everything raised that
  // year, wherever the candles were sold. `years` comes from Grist with the year's total, its
  // orders and candles, its channels (they add up to the total) and its non-profits.
  const years = [...data.years].sort((a, b) => a.year - b.year);
  const saleOf = (year) => candleSaleEvents.find((e) => e.year === year);
  const postsForEvent = (e) =>
    (e.posts || []).map((p, index) => ({
      ...p,
      index,
      year: e.year,
      event: e.slug,
      eventKind: e.kind,
      eventName: e.name,
    }));
  const postsForYear = (year) =>
    events
      .filter((e) => e.year === year)
      .sort((a, b) => (a.kind === "candle-sale" ? -1 : 1) - (b.kind === "candle-sale" ? -1 : 1))
      .flatMap(postsForEvent);

  const latestYear = Math.max(...years.map((y) => y.year));
  const maxYearTotal = Math.max(...years.map((y) => y.raised));
  // Tallest bar tops out at this % of the plot, leaving headroom for the $ label above it.
  const BAR_MAX_PCT = 82;

  // ---- the channels: where a sale was made ----
  // At the candle sale, online (an order placed ahead of a sale or after it), or at a market or
  // other special event. One colour each, the same on every chart, in this order.
  const CHANNELS = [
    { key: "sale", kind: "candle-sale", label: "Candle sale" },
    { key: "online", kind: "online", label: "Online" },
    { key: "event", kind: "special-event", label: "Markets & events" },
  ];
  const channelKey = (kind) => (CHANNELS.find((c) => c.kind === kind) || CHANNELS[2]).key;
  const channelOrder = (kind) => CHANNELS.findIndex((c) => c.kind === kind);
  const channelsOf = (y) =>
    [...y.channels]
      .sort((a, b) => channelOrder(a.kind) - channelOrder(b.kind))
      .map((c) => ({
        name: c.name,
        kind: c.kind,
        key: channelKey(c.kind),
        raised: c.raised,
        raisedDisplay: fmt(c.raised),
        orders: c.orders,
        candles: c.candles,
        sharePct: Math.round((c.raised / y.raised) * 100),
        // within the year's own bar, and against the tallest year
        widthPct: round1((c.raised / y.raised) * 100),
      }));

  // ---- per-year, carrying a running cumulative + previous-year reference ----
  let cumulative = 0;
  let prevRaised = null;
  const perYear = years.map((y) => {
    const sale = saleOf(y.year) || {};
    cumulative += y.raised;
    const growthPct = prevRaised === null ? null : round1(((y.raised - prevRaised) / prevRaised) * 100);
    const row = {
      slug: sale.slug || String(y.year),
      year: y.year,
      raised: y.raised,
      raisedDisplay: fmt(y.raised),
      cumulative,
      cumulativeDisplay: fmt(cumulative),
      growthPct,
      growthDisplay: signedPct(growthPct),
      deltaDollars: prevRaised === null ? null : y.raised - prevRaised,
      orders: y.orders,
      candles: y.candles,
      channels: channelsOf(y),
      barHeightPct: Math.round((y.raised / maxYearTotal) * BAR_MAX_PCT),
      isLatest: y.year === latestYear,
      participants: sale.participants || null,
      takeaway: sale.takeaway || "",
      posts: postsForYear(y.year),
    };
    prevRaised = y.raised;
    return row;
  });
  // Which channels any year has used, for a chart's legend.
  const channelLegend = CHANNELS.filter((c) => perYear.some((y) => y.channels.some((ch) => ch.key === c.key)));

  const latest = perYear[perYear.length - 1];
  const grandTotal = years.reduce((s, y) => s + y.raised, 0);
  const totalCandles = years.reduce((s, y) => s + y.candles, 0);
  const totalOrders = years.reduce((s, y) => s + y.orders, 0);
  const totalParticipants = candleSaleEvents.reduce((s, e) => s + (e.participants || 0), 0);
  const yearCount = years.length;
  const avgPerYear = Math.round(grandTotal / yearCount);
  // Everything raised through each channel, all years together.
  const channelTotals = CHANNELS.map((c) => {
    const rows = perYear.flatMap((y) => y.channels.filter((ch) => ch.key === c.key));
    const raised = rows.reduce((s, ch) => s + ch.raised, 0);
    return {
      ...c,
      raised,
      raisedDisplay: fmt(raised),
      orders: rows.reduce((s, ch) => s + ch.orders, 0),
      candles: rows.reduce((s, ch) => s + ch.candles, 0),
      sharePct: Math.round((raised / grandTotal) * 100),
    };
  }).filter((c) => c.raised > 0);

  // ---- the flat nonprofit ledger (every non-profit of every year) ----
  // Feeds the Impact page + home logo wall. A special event's own pick (a market's host chose it)
  // keeps the event's name as a badge.
  const eventPickOf = (year, slug) =>
    specialEvents.find((e) => e.year === year && e.supported.some((s) => s.slug === slug));
  const nonprofits = years.flatMap((y) =>
    y.supported.map((s) => {
      const from = eventPickOf(y.year, s.slug);
      return {
        ...s,
        year: y.year,
        event: String(y.year),
        eventKind: from ? "special-event" : "year",
        eventName: from ? from.name : `${y.year} results`,
        eventUrl: `/${y.year}/`,
      };
    })
  );

  // ---- the Impact-page year filter (newest first) ----
  const eventList = [...perYear].reverse().map((y) => ({
    slug: String(y.year),
    path: String(y.year),
    name: String(y.year),
    year: y.year,
    kind: "year",
    raised: y.raised,
    raisedDisplay: y.raisedDisplay,
    candles: y.candles,
    orders: y.orders,
    orgCount: years.find((x) => x.year === y.year).supported.length,
    takeaway: y.takeaway,
    channels: y.channels,
  }));

  // ---- a page per year (src/event.njk), oldest first ----
  // A finished year reads from events.json. This year's sale reads from causes.json
  // until its results are in, at the same URL.
  const money = (n) =>
    "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const listNames = (names) =>
    names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
  const statsOf = (year) => saleStats.years.find((s) => s.year === year);
  const finishedEventPages = perYear.map((row) => {
    const y = years.find((x) => x.year === row.year);
    const label = `${row.year} results`;
    const headline = `We raised $${row.raisedDisplay}.`;
    const stats = statsOf(row.year) || {};
    const scents = [...(stats.scents || [])].filter((s) => s.sold > 0).sort((a, b) => b.sold - a.sold);
    const maxScent = Math.max(1, ...scents.map((s) => s.sold));
    const sizes = stats.orderDistribution || [];
    const maxSize = Math.max(1, ...sizes.map((d) => d.transactions));
    const pays = [...(stats.paymentMethods || [])].filter((p) => p.count > 0).sort((a, b) => b.count - a.count);
    const payTotal = pays.reduce((s, p) => s + p.count, 0);
    return {
      path: String(row.year),
      navLabel: String(row.year),
      kind: "year",
      year: row.year,
      upcoming: false,
      label,
      headline,
      takeaway: row.takeaway,
      raisedDisplay: row.raisedDisplay,
      growthDisplay: row.growthPct === null ? "" : row.growthDisplay,
      candles: row.candles,
      orders: row.orders,
      channels: row.channels,
      // One channel means the whole year was the sale: no breakdown to show.
      hasChannels: row.channels.length > 1,
      hasNotes: y.supported.some((s) => s.reason),
      picks: y.supported.map((s) => {
        const from = eventPickOf(row.year, s.slug);
        return { ...s, amountDisplay: money(s.amount), fromEvent: from ? from.name : "" };
      }),
      scents: scents.map((s) => ({ ...s, barPct: Math.round((s.sold / maxScent) * 100) })),
      scentsSold: scents.reduce((s, x) => s + x.sold, 0),
      orderSizes: sizes.map((d) => ({ ...d, barPct: Math.round((d.transactions / maxSize) * 100) })),
      payments: pays.map((p) => ({ ...p, sharePct: Math.round((p.count / payTotal) * 100) })),
      statsNote: stats.note || "",
      posts: row.posts,
      title: `${label} \u2014 Things 4 Good`,
      description: `In ${row.year} Things 4 Good raised $${row.raisedDisplay} for ${listNames(y.supported.map((s) => s.name))}. Where it was sold, who picked each cause, and the numbers.`,
      card: { kicker: label, name: headline, summary: row.takeaway, photo: "impact" },
    };
  });
  const FAMILY = ["Jamie", "Tammy", "Mazie", "Tyler"];
  const upcomingEventPages =
    causes.list.length && !years.some((y) => y.year === causes.year)
      ? [
          {
            path: String(causes.year),
            navLabel: String(causes.year),
            kind: "year",
            year: causes.year,
            upcoming: true,
            label: `The ${causes.year} candle sale`,
            headline: "The four causes we picked.",
            hasNotes: true,
            picks: FAMILY.map((who) => causes.list.find((c) => c.who === who) || { who, soon: true }),
            posts: [],
            title: `The ${causes.year} candle sale \u2014 Things 4 Good`,
            description: `The Thingelstad family's ${causes.year} candle sale is ${site.saleDates} in Minneapolis. The four causes we picked, and why.`,
            card: {
              kicker: `The ${causes.year} candle sale`,
              name: "The four causes we picked.",
              accent: "we picked.",
              summary: "Who picked each one, and why.",
              photo: "home",
              saleFacts: true,
            },
          },
        ]
      : [];
  const eventPages = [...finishedEventPages, ...upcomingEventPages];

  // ---- old addresses (src/moved.njk) ----
  // A market or other special event used to have a page of its own. It is a channel of its year
  // now, so its address sends people to the year.
  const moved = [
    ...specialEvents.map((e) => ({ from: e.slug, to: `/${e.year}/`, name: `${e.name}, ${e.year}` })),
    { from: "preorder", to: "/order/", name: "Preorder & Pickup" },
  ];

  // ---- curated blog archive ----
  // Blog posts stay manually curated in events.json so this site can highlight the
  // best context without trying to mirror the whole Things 4 Good category feed.
  const allPosts = perYear
    .flatMap((y) => y.posts)
    .sort((a, b) => b.year - a.year || a.index - b.index);
  const featuredPosts = allPosts.filter((p) => p.featured).slice(0, 3);
  const journalPosts = featuredPosts.length ? featuredPosts : allPosts.slice(0, 3);
  const annualStories = [...perYear]
    .reverse()
    .map((y) => ({
      slug: y.slug,
      year: y.year,
      raisedDisplay: y.raisedDisplay,
      candles: y.candles,
      orders: y.orders,
      takeaway: y.takeaway,
      posts: y.posts,
    }))
    .filter((y) => y.posts.length);

  // ---- records ----
  const biggestYearRow = perYear.reduce((a, b) => (b.raised > a.raised ? b : a));
  const biggestLeapRow = perYear
    .filter((y) => y.growthPct !== null)
    .reduce((a, b) => (b.growthPct > a.growthPct ? b : a));

  const records = {
    biggestYear: {
      year: biggestYearRow.year,
      raisedDisplay: "$" + biggestYearRow.raisedDisplay,
      candles: biggestYearRow.candles,
      orders: biggestYearRow.orders,
    },
    biggestLeap: {
      year: biggestLeapRow.year,
      growthDisplay: biggestLeapRow.growthDisplay,
      deltaDollars: biggestLeapRow.deltaDollars,
      deltaDisplay: "+$" + fmt(biggestLeapRow.deltaDollars),
    },
    tightestRace: {
      year: site.tightestRace.year,
      spreadDisplay: site.tightestRace.spreadPct + "%",
    },
  };

  // ---- candle math (playful estimates from total candles × documented constants) ----
  const c = site.candleConstants;
  const burnHrs = Math.round(totalCandles * c.burnHrsPerCandle);
  const candleMath = {
    waxLbs: round10(totalCandles * c.waxLbsPerCandle),
    wickFt: round10(totalCandles * c.wickFtPerCandle),
    burnHrs,
    burnHrsDisplay: burnHrs >= 1000 ? Math.round(burnHrs / 1000) + "k" : fmt(burnHrs),
    avgPerYearDisplay: fmt(avgPerYear),
  };

  // ---- operational sale stats ----
  // saleStats.json counts every order of a year, wherever it was made, so its years agree with
  // events.json. A year's scents (made, sold, left) are what was poured for the candle sale.
  const saleYears = saleStats.years;
  const maxSaleRaised = Math.max(...saleYears.map((y) => y.raised));
  const maxSaleCandles = Math.max(...saleYears.map((y) => y.candlesSold));
  const maxSaleTransactions = Math.max(...saleYears.map((y) => y.transactions));
  const latestSale = saleYears[saleYears.length - 1];
  const totalTransactions = saleYears.reduce((s, y) => s + y.transactions, 0);
  const totalCandlesSold = saleYears.reduce((s, y) => s + y.candlesSold, 0);
  const totalPaymentCount = saleYears.flatMap((y) => y.paymentMethods).reduce((s, p) => s + p.count, 0);
  const totalVenmoCount = saleYears
    .flatMap((y) => y.paymentMethods)
    .filter((p) => p.method === "Venmo")
    .reduce((s, p) => s + p.count, 0);
  const latestPaymentTotal = latestSale.paymentMethods.reduce((s, p) => s + p.count, 0);
  const latestVenmoCount = latestSale.paymentMethods.find((p) => p.method === "Venmo")?.count || 0;
  const orderTotals = new Map();
  saleYears.forEach((y) => {
    y.orderDistribution.forEach((d) => {
      orderTotals.set(d.candles, (orderTotals.get(d.candles) || 0) + d.transactions);
    });
  });
  const allOrderDistribution = [...orderTotals.entries()]
    .map(([candles, transactions]) => ({ candles, transactions }))
    .sort((a, b) => a.candles - b.candles);
  const maxOrderTransactions = Math.max(...allOrderDistribution.map((d) => d.transactions));
  const latestMaxOrderTransactions = Math.max(...latestSale.orderDistribution.map((d) => d.transactions));
  const maxLatestScentSold = Math.max(...latestSale.scents.map((s) => s.sold));
  const topLatestScent = latestSale.scents.reduce((a, b) => (b.sold > a.sold ? b : a));
  const latestLeft = latestSale.candlesLeft || 0;
  // What the sale's own pour sold: made minus left, so the three figures always agree.
  const latestPourSold = (latestSale.candlesMade || 0) - latestLeft;
  const operations = {
    sourceNote: saleStats._note,
    years: saleYears.map((y) => ({
      ...y,
      raisedDisplay: fmt(y.raised),
      growthDisplay: signedPct(y.growthPct),
      transactionGrowthDisplay: y.transactionGrowthPct === null ? "start" : pct(y.transactionGrowthPct),
      raisedBarPct: Math.round((y.raised / maxSaleRaised) * 100),
      candleBarPct: Math.round((y.candlesSold / maxSaleCandles) * 100),
      transactionBarPct: Math.round((y.transactions / maxSaleTransactions) * 100),
      channels: (perYear.find((row) => row.year === y.year) || { channels: [] }).channels,
    })),
    latest: {
      ...latestSale,
      raisedDisplay: fmt(latestSale.raised),
      venmoShareDisplay: pct((latestVenmoCount / latestPaymentTotal) * 100),
      paymentTotal: latestPaymentTotal,
      pourSold: latestPourSold,
      maxOrderTransactions: latestMaxOrderTransactions,
      scents: latestSale.scents.map((s) => ({
        ...s,
        barPct: Math.round((s.sold / maxLatestScentSold) * 100),
        leftDisplay: s.left === 0 ? "sold out" : s.left > 0 ? s.left + " left" : Math.abs(s.left) + " over",
      })),
    },
    totals: {
      candlesSold: totalCandlesSold,
      candlesSoldDisplay: fmt(totalCandlesSold),
      transactions: totalTransactions,
      avgCandlesPerTransaction: (totalCandlesSold / totalTransactions).toFixed(1),
      paymentCount: totalPaymentCount,
      venmoCount: totalVenmoCount,
      venmoShareDisplay: pct((totalVenmoCount / totalPaymentCount) * 100),
      waxLbs: Math.round(totalCandlesSold * c.waxLbsPerCandle),
      wickFt: Math.round(totalCandlesSold * c.wickFtPerCandle),
      burnHrsDisplay: fmt(Math.round(totalCandlesSold * c.burnHrsPerCandle)),
      latestLeft,
    },
    allOrderDistribution: allOrderDistribution.map((d) => ({
      ...d,
      barPct: Math.round((d.transactions / maxOrderTransactions) * 100),
    })),
    latestOrderDistribution: latestSale.orderDistribution.map((d) => ({
      ...d,
      barPct: Math.round((d.transactions / latestMaxOrderTransactions) * 100),
    })),
    topLatestScent,
    milestones: saleStats.milestones,
    materialCost: {
      ...saleStats.materialCost,
      costRangeDisplay: "$" + saleStats.materialCost.costLow.toFixed(2) + "-$" + saleStats.materialCost.costHigh.toFixed(2),
      discountRangeDisplay: "$" + saleStats.materialCost.discountLow.toFixed(2) + "-$" + saleStats.materialCost.discountHigh.toFixed(2),
      allTimeCostRangeDisplay:
        "$" + fmt(Math.round(totalCandlesSold * saleStats.materialCost.discountLow)) +
        "-$" + fmt(Math.round(totalCandlesSold * saleStats.materialCost.discountHigh)),
    },
  };

  // ---- the home "raised" stat band ----
  const raisedStats = [
    { value: String(nonprofits.length), label: "Organizations supported" },
    { value: String(yearCount), label: "Years &amp; counting" },
    { value: "$" + site.pricePerCandle, label: "Per candle &middot; same as day one" },
  ];

  // ---- the home impact-chart footer stats ----
  const footStats = [
    // Totals that only ever go up (Jamie, 2026-12-16: growth read "+-8.7%" after 2026).
    { value: fmt(totalCandles), label: "Total candles sold" },
    { value: fmt(totalParticipants), label: "People who have participated" },
    { value: fmt(burnHrs), label: "Hours of candlelight" },
  ];

  return {
    perYear,
    latestYear,
    latest,
    everyYearGrew: perYear.every((y) => y.growthPct === null || y.growthPct > 0),
    channelLegend,
    channelTotals,
    totalOrders,
    totalOrdersDisplay: fmt(totalOrders),
    grandTotal,
    grandTotalDisplay: fmt(grandTotal),
    totalCandles,
    totalCandlesDisplay: fmt(totalCandles),
    totalParticipants,
    orgCount: nonprofits.length,
    yearCount,
    avgPerYear,
    avgPerYearDisplay: fmt(avgPerYear),
    pricePerCandle: site.pricePerCandle,
    nonprofits,
    eventList,
    eventPages,
    moved,
    allPosts,
    journalPosts,
    annualStories,
    records,
    candleMath,
    operations,
    raisedStats,
    footStats,
  };
})();
