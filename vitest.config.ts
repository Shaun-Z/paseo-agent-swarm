module.exports = {
  resolve: { alias: { "react-native": "react-native-web" } },
  test: {
    setupFiles: ["./tests/setup-paseo-home.ts"],
  },
} satisfies import("vitest/config").ViteUserConfig;
