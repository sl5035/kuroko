// What the bundler makes of an import that ends in "?worker&url": the address of the file it builds that module into.
declare module "*?worker&url" {
  const address: string
  export { address as default }
}
