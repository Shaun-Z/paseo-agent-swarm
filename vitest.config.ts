module.exports = {
  test: {
    setupFiles: ["./tests/setup-paseo-home.ts"],
  },
} satisfies { test: import("vitest/config").TestUserConfig };
