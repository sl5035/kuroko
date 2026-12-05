// What every test gets for "electron": the real package fetches Electron's binary when it is first loaded.
// It exports nothing, because a test that needs something from Electron supplies it with vi.mock("electron").
export {}
