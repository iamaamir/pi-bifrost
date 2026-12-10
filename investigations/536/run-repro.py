import json, pathlib, subprocess, sys, time, os, signal
d=pathlib.Path(sys.argv[1]); d.mkdir(parents=True,exist_ok=True)
cmd=sys.argv[2:]; (d/"command.json").write_text(json.dumps(cmd))
start=time.monotonic()
with (d/"stdout").open("w") as stdout,(d/"stderr").open("w") as stderr:
    p=subprocess.Popen(cmd,stdout=stdout,stderr=stderr,start_new_session=True)
    traced=False
    marker=None
    timed_out=False
    while p.poll() is None:
        if marker is None and "exit requested" in (d/"stderr").read_text():
            marker=time.monotonic()
        if marker is not None and time.monotonic()-marker>2 and not traced:
            traced=True
            with (d/"gdb.txt").open("w") as g:
                try:
                    x=subprocess.run(["sudo","-n","gdb","-q","-nx","-batch","-ex","set pagination off","-ex","thread apply all bt","-p",str(p.pid)],stdout=g,stderr=subprocess.STDOUT,timeout=3)
                    (d/"gdb-exit").write_text(str(x.returncode))
                except (OSError,subprocess.TimeoutExpired) as e: (d/"gdb-error").write_text(str(e))
        if time.monotonic()-start>12:
            timed_out=True
            os.killpg(p.pid, signal.SIGKILL)
            break
        time.sleep(.02)
    rc=p.wait()
(d/"result.json").write_text(json.dumps(dict(code=rc,timed_out=timed_out,exit_requested=marker is not None,seconds=time.monotonic()-start,traced=traced)))
