import tseslint from "typescript-eslint";

const BROWSER_AND_TEST_FILES = [
  "src/app.ts",
  "src/api-client.ts",
  "src/dialog-state.ts",
  "src/sources.ts",
  "src/actions.ts",
  "src/**/*.test.ts"
];

export default tseslint.config(
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
      "@typescript-eslint/return-await": ["error", "in-try-catch"]
    }
  },
  {
    files: ["src/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "off"
    }
  },
  {
    files: ["src/**/*.ts"],
    ignores: [...BROWSER_AND_TEST_FILES, "src/outbound.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message: "Use src/outbound.ts for server outbound HTTP requests."
        }
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:https",
              message: "Use src/outbound.ts for server outbound HTTPS requests."
            },
            {
              name: "https",
              message: "Use src/outbound.ts for server outbound HTTPS requests."
            },
            {
              name: "node:http",
              importNames: ["get", "request"],
              message: "Use src/outbound.ts for server outbound HTTP requests."
            },
            {
              name: "http",
              importNames: ["get", "request"],
              message: "Use src/outbound.ts for server outbound HTTP requests."
            }
          ]
        }
      ]
    }
  }
);
