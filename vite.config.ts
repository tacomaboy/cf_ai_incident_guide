import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [agents(), react(), cloudflare()],
  // Slack and Jira reach `npm run dev` through a Cloudflare quick tunnel (docs/demo-setup.md), whose
  // host is a random *.trycloudflare.com name that Vite's host check would otherwise refuse.
  server: { allowedHosts: [".trycloudflare.com"] },
});
