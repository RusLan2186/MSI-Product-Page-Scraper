# MSI Product Page Scraper

A simple product scraper built with **Node.js** and **Playwright**.

The scraper extracts product information from the MSI US Store product page and saves the result as JSON.

## Target page

https://us-store.msi.com/Motherboards/Intel-Platform-Motherboard/INTEL-Z890/MAG-Z890-TOMAHAWK-WIFI

## Tech Stack

- Node.js
- JavaScript
- Playwright

## Installation

Install dependencies:

```bash
npm install
```

Install the Playwright browser:

```bash
npx playwright install chromium
```

## Run

```bash
npm run scrape
```

After execution, the scraped data will be saved to:

```
output/product.json
```


