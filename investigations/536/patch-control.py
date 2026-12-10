import pathlib,sys
p=pathlib.Path(sys.argv[1])
s=p.read_text()
old='const args = ["-e", extensionPath, ...extraExtensions.flatMap((path) => ["-e", path]), "--approve", "--mode", "rpc", "--no-session"];'
new='const args = [...(extensionPath === null ? [] : ["-e", extensionPath]), ...extraExtensions.flatMap((path) => ["-e", path]), "--approve", "--mode", "rpc", "--no-session"];'
assert s.count(old)==1
s=s.replace(old,new)
anchor='  registerNativeDefaultCases(() => server.port);\n'
assert s.count(anchor)==1
control='''  it("536 native Pi-only physical fake-provider control", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-only-536-home-"));
    const work = mkdtempSync(join(tmpdir(), "pi-only-536-work-"));
    try {
      writePiModels({ home, port: server.port, models: [{ id: "healthy", reasoning: false }] });
      const before = await fakeStats(server.port);
      const rpc = startRpc({ home, work, extensionPath: null, model: "fake/healthy" });
      try {
        await rpc.userTurn("synthetic healthy request");
        const after = await fakeStats(server.port);
        assert.deepEqual(after.stats.slice(before.stats.length).filter(item => item.kind === "generation").map(item => item.model), ["healthy"]);
        assertNoNetworkViolations(home);
      } finally { await rpc.close(); }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
'''
p.write_text(s.replace(anchor,anchor+control))
