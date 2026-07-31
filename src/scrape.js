const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const URL =
  "https://us-store.msi.com/Motherboards/Intel-Platform-Motherboard/INTEL-Z890/MAG-Z890-TOMAHAWK-WIFI";

const OUTPUT_PATH = path.join(__dirname, "..", "output", "product.json");


function parsePrice(text) {
  if (!text) return null;
  const cleaned = text.replace(/[^\d.]/g, "");
  if (!cleaned) return null;
  const value = parseFloat(cleaned);
  return Number.isNaN(value) ? null : value;
}


function normalizeAvailability(text) {
  if (!text) return null;
  const t = text.toLowerCase();
  if (t.includes("out of stock")) return "out_of_stock";
  if (t.includes("pre-order") || t.includes("preorder")) return "pre_order";
  if (t.includes("in stock")) return "in_stock";
  return null;
}

function toNullableString(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed.length ? trimmed : null;
}

function toNullableNumber(value) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isNaN(num) ? null : num;
}

function dedupe(list) {
  return Array.from(new Set(list.filter(Boolean)));
}


async function extractJsonLd(page) {
  const blocks = await page.evaluate(() => {
    return Array.from(
      document.querySelectorAll('script[type="application/ld+json"]'),
    ).map((el) => el.textContent);
  });

  for (const raw of blocks) {
    try {
      const parsed = JSON.parse(raw);
      const candidates = Array.isArray(parsed) ? parsed : [parsed];
      for (const candidate of candidates) {
        const graph = candidate["@graph"] ? candidate["@graph"] : [candidate];
        for (const node of graph) {
          if (node && node["@type"] === "Product") return node;
        }
      }
    } catch (err) {
      console.warn("Failed to parse JSON-LD block:", err.message);
    }
  }
  return null;
}

async function extractItemId(page) {
  return page.evaluate(() => {
    const input = document.querySelector('input[name="product_id"]');
    return input ? input.value.trim() : null;
  });
}

async function extractRating(page) {
  return page.evaluate(() => {
    const el = document.querySelector("#average-rating-info");
    if (!el) return { starRating: null, reviewCount: null };
    const text = el.textContent.trim();
    const match = text.match(/([\d.]+)\s*\((\d+)\)/);
    if (!match) return { starRating: null, reviewCount: null };
    return {
      starRating: parseFloat(match[1]),
      reviewCount: parseInt(match[2], 10),
    };
  });
}

async function extractDescription(page) {
  return page.evaluate(() => {
    const el = document.querySelector(
      ".resellerKVContent__description .context",
    );
    return el ? el.textContent.trim() : null;
  });
}

async function extractBrand(page) {
  return page.evaluate(() => {
    const logo = document.querySelector("#logo img");
    if (!logo || !logo.alt) return null;
    const match = logo.alt.match(/^[A-Za-z]+/);
    return match ? match[0] : null;
  });
}

// ---------- Breadcrumbs ----------
async function extractBreadcrumbs(page) {
  return page.evaluate(() => {
    const containers = [
      'nav[aria-label="breadcrumb"]',
      ".breadcrumb",
      "ol.breadcrumb",
      '[class*="breadcrumb"]',
    ];

    let container = null;
    for (const selector of containers) {
      container = document.querySelector(selector);
      if (container) break;
    }
    if (!container) return [];

    const items = Array.from(container.querySelectorAll("li, span, a"))
      .map((el) => {
        const isLink = el.tagName === "A";
        const name = el.textContent.trim();
        const url = isLink ? el.href : null;
        return { name, url };
      })
      .filter((item) => item.name.length > 0 && !/^[\s>\/»›\-|]+$/.test(item.name));

    const result = [];
    for (const item of items) {
      const prev = result[result.length - 1];
      if (prev && prev.name === item.name) {
        if (!prev.url && item.url) prev.url = item.url;
        continue;
      }
      result.push(item);
    }
    return result;
  });
}

function stripHomeAndCurrent(crumbs, title) {
  return crumbs.filter(
    (crumb) => crumb.name.toLowerCase() !== "home" && crumb.name !== title,
  );
}

// ---------- Price & availability ----------
async function extractPriceAvailability(page) {
  const { priceTexts, wrapperText } = await page.evaluate(() => {
    const wrapper = document.querySelector("#prices-wrapper");
    if (!wrapper) return { priceTexts: [], wrapperText: "" };

    const priceTexts = Array.from(wrapper.querySelectorAll("span"))
      .map((el) => el.textContent.trim())
      .filter((text) => /\d/.test(text));

    return { priceTexts, wrapperText: wrapper.textContent || "" };
  });

  const numbers = dedupe(priceTexts.map(parsePrice).filter((n) => n !== null));

  let price = null;
  let salePrice = null;

  if (numbers.length >= 2) {
    price = Math.max(...numbers);
    salePrice = Math.min(...numbers);
  } else if (numbers.length === 1) {
    price = numbers[0];
  }

  const availability = normalizeAvailability(wrapperText);
  return { price, salePrice, availability };
}

// ---------- Images ----------
async function extractImages(page) {
  return page.evaluate(() => {
    const main = document.querySelector("#imagePopup");
    const mainUrl = main ? main.src : null;

    const thumbUrls = Array.from(
      document.querySelectorAll(".product-detail-thumb-bto"),
    )
      .map((img) => img.getAttribute("popup_img") || img.src)
      .filter(Boolean);

    return { mainUrl, thumbUrls };
  });
}

// ---------- Specs table ----------
async function extractSpecs(page) {
  return page.evaluate(() => {
    const tables = Array.from(
      document.querySelectorAll("table.table-borderless"),
    );

    const rows = [];
    for (const table of tables) {
      const tableRows = Array.from(table.querySelectorAll("tr"))
        .map((tr) => Array.from(tr.querySelectorAll("th, td")))
        .filter((cells) => cells.length === 2)
        .map(([name, value]) => ({
          name: name.textContent.replace(/\s+/g, " ").trim(),
          value: value.textContent.replace(/\s+/g, " ").trim() || null,
        }))
        .filter((row) => row.name.length > 0);
      rows.push(...tableRows);
    }
    return rows;
  });
}

function findSpecValue(specs, keywords) {
  const match = specs.find((row) =>
    keywords.some((kw) => row.name.toLowerCase().includes(kw)),
  );
  return match ? match.value : null;
}

// ---------- Anti-bot helpers ----------

async function isAccessDenied(page) {
  return page.evaluate(() => {
    const bodyText = document.body ? document.body.innerText : "";
    return (
      document.title.trim().toLowerCase() === "access denied" ||
      /access denied/i.test(bodyText.slice(0, 500)) ||
      /reference #\d+\.[a-f0-9]+\.\d+/i.test(bodyText)
    );
  });
}

async function gotoWithRetry(page, url, { attempts = 2, waitMs = 5000 } = {}) {
  let lastErr = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });

      if (await isAccessDenied(page)) {
        lastErr = new Error(
          `Blocked by bot protection (Access Denied) on attempt ${attempt}/${attempts}`,
        );
        console.warn(lastErr.message);
        if (attempt < attempts) {
          await page.waitForTimeout(waitMs);
          continue;
        }
        throw lastErr;
      }

      return; 
    } catch (err) {
      lastErr = err;
      if (attempt < attempts) {
        console.warn(
          `Navigation attempt ${attempt}/${attempts} failed: ${err.message}. Retrying...`,
        );
        await page.waitForTimeout(waitMs);
      }
    }
  }

  throw lastErr;
}

async function scrape() {
  const browser = await chromium.launch({
    headless: true,
    channel: "chrome",
  });

  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
    viewport: { width: 1366, height: 768 },
    locale: "en-US",
  });


  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", {
      get: () => undefined,
    });
  });

  const page = await context.newPage();

  try {
    await gotoWithRetry(page, URL, { attempts: 2, waitMs: 5000 });

    try {
      await page.waitForLoadState("networkidle", { timeout: 10000 });
    } catch (err) {
      console.log("networkidle wait timed out, continuing anyway...");
    }
    await page.waitForSelector("h2.crop-text-2.title", { timeout: 15000 });

    const jsonLd = await extractJsonLd(page);
    const breadcrumbsRaw = await extractBreadcrumbs(page);
    const { price, salePrice, availability } =
      await extractPriceAvailability(page);
    const { mainUrl, thumbUrls } = await extractImages(page);
    const specs = await extractSpecs(page);
    const itemId =
      toNullableString(jsonLd?.sku) || (await extractItemId(page));
    const { starRating, reviewCount } = jsonLd?.aggregateRating
      ? {
          starRating: toNullableNumber(jsonLd.aggregateRating.ratingValue),
          reviewCount: toNullableNumber(jsonLd.aggregateRating.reviewCount),
        }
      : await extractRating(page);
    const description =
      toNullableString(jsonLd?.description) ||
      (await extractDescription(page));
    const brand =
      toNullableString(jsonLd?.brand?.name || jsonLd?.brand) ||
      (await extractBrand(page));

    const title = toNullableString(
      await page
        .locator("h2.crop-text-2.title")
        .textContent()
        .catch(() => null),
    );

    const categoryCrumbs = stripHomeAndCurrent(breadcrumbsRaw, title);

    const productCategory = categoryCrumbs.length
      ? categoryCrumbs.map((c) => c.name).join(" > ")
      : null;

    const gtin =
      toNullableString(jsonLd?.gtin13) ||
      toNullableString(jsonLd?.gtin) ||
      toNullableString(findSpecValue(specs, ["gtin", "upc"]));

    const mpn =
      toNullableString(jsonLd?.mpn) ||
      toNullableString(
        findSpecValue(specs, ["manufacturer number", "part number", "mpn"]),
      );

    const additionalImages = dedupe(thumbUrls).filter(
      (url) => url !== mainUrl,
    );

    const product = {
      url: page.url(),
      item_id: itemId,
      title,
      brand,
      product_category: productCategory,
      category_tree: categoryCrumbs,
      description,
      price,
      sale_price: salePrice,
      availability,
      image_url: mainUrl || null,
      additional_image_urls: additionalImages,
      specs,
      star_rating: starRating,
      review_count: reviewCount,
      gtin,
      mpn,
      scraped_at: new Date().toISOString(),
    };

    fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
    fs.writeFileSync(OUTPUT_PATH, JSON.stringify(product, null, 2), "utf-8");
    console.log(`Saved product data to ${OUTPUT_PATH}`);
  } catch (err) {
    console.error("Scraping failed:", err.message);
    try {
      const debugDir = path.join(__dirname, "..", "output");
      fs.mkdirSync(debugDir, { recursive: true });
      await page.screenshot({
        path: path.join(debugDir, "debug-screenshot.png"),
        fullPage: true,
      });
      fs.writeFileSync(
        path.join(debugDir, "debug-page.html"),
        await page.content(),
        "utf-8",
      );
      console.log("Saved debug-screenshot.png and debug-page.html to output/");
    } catch (debugErr) {
      console.error("Could not save debug info:", debugErr.message);
    }
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

scrape();