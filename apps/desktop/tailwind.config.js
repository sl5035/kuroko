/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./src/renderer/index.html", "./src/renderer/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: { sans: ["Inter Variable", "system-ui", "sans-serif"] },
      // The overlay's colours, in one place. tests/theme.test.ts checks they stay readable over a white page.
      colors: {
        // Vermilion. `fill` is a deeper shade for buttons and `hover` deeper still, so white text reads at 4.5:1 on both.
        accent: { DEFAULT: "#FF5B3A", fill: "#D63F22", hover: "#C93A1E" },
        // Flat and see-through, no blur: opaque enough that the text levels below stay readable over a white page.
        surface: "rgb(16 17 20 / 0.9)",
        // The lit edge: a cool hairline ring and a brighter top highlight.
        edge: "rgb(210 222 255 / 0.2)",
        highlight: "rgb(255 255 255 / 0.22)",
        // Menus that open over the panel: opaque, so what is under them never shows through.
        popover: "#1b1c20",
        // Text levels: content, secondary, hints and meta, placeholders and the faintest labels.
        fg: { DEFAULT: "rgb(255 255 255 / 0.92)", 2: "rgb(255 255 255 / 0.72)", 3: "rgb(255 255 255 / 0.5)", 4: "rgb(255 255 255 / 0.36)" }
      },
      // The type sizes. cn is told each by name (TYPE_SIZES), and tests/class-names.test.ts checks that the two lists agree.
      fontSize: {
        // 11 px is only for meta; what you read during a call is 13 to 14 px.
        meta: ["11px", "16px"],
        ui: ["12px", "16px"],
        body: ["13px", "20px"],
        content: ["14px", "22px"]
      },
      transitionTimingFunction: { out: "cubic-bezier(0.23, 1, 0.32, 1)" },
      keyframes: {
        "fade-in": { from: { opacity: 0, transform: "translateY(4px)" }, to: { opacity: 1, transform: "translateY(0)" } }
      },
      animation: { "fade-in": "fade-in 150ms cubic-bezier(0.23, 1, 0.32, 1)" }
    }
  },
  plugins: []
}
