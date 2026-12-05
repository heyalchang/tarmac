#!/usr/bin/env node

import { userInfo } from "node:os";

const baseUrl = process.env.TARMAC_URL ?? "http://127.0.0.1:9111";
const selfLabel = process.env.TARMAC_SELF_LABEL || `com.${userInfo().username}.tarmac`;
const maxAttempts = 10;
const retryDelayMs = 1000;

async function getJson(path) {
  const response = await fetch(`${baseUrl}${path}`);
  if (!response.ok) {
    throw new Error(`${path} returned HTTP ${response.status}`);
  }
  return response.json();
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let lastError;
for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
  try {
    const health = await getJson("/health");
    if (health?.status !== "ok") {
      throw new Error(`/health returned ${JSON.stringify(health)}`);
    }

    const inventory = await getJson("/api/inventory");
    if (!inventory || !Array.isArray(inventory.jobs)) {
      throw new Error("/api/inventory missing jobs[]");
    }
    if (!inventory.stats || typeof inventory.stats.total !== "number") {
      throw new Error("/api/inventory missing stats");
    }

    const self = inventory.jobs.find((job) => job.label === selfLabel);
    if (!self) {
      throw new Error(`${selfLabel} missing from inventory`);
    }
    if (!self.loaded) {
      throw new Error(`${selfLabel} is not loaded`);
    }
    if (self.health !== "running") {
      throw new Error(`${selfLabel} health is ${self.health}`);
    }

    console.log(`smoke ok: ${selfLabel} running on ${baseUrl}`);
    process.exit(0);
  } catch (error) {
    lastError = error;
    if (attempt < maxAttempts) {
      await sleep(retryDelayMs);
    }
  }
}

throw lastError;
