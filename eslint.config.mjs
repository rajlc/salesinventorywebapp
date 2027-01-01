import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next:
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Exclude nested mobile app, native Android project, Supabase Edge Functions, and scratch/script folders
    "inventory-web-mobileapp/**",
    "android/**",
    "supabase/functions/**",
    "scratch/**",
    "scripts/**",
    "public/sw.js",
    "public/workbox-*.js",
  ]),
]);

export default eslintConfig;
