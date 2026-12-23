"""Test a harmless launchd variable with an already running LaunchServices client."""

import json
import os
from pathlib import Path
import plistlib
import select
import subprocess
import sys
import tempfile
import time
import uuid


PROBE = r'''
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(void) {
    const char *value = getenv(TEST_KEY);
    char result = !value ? '-' : strcmp(value, "published") == 0 ? '+' : '?';
    int fd = open(RESULT_FILE, O_WRONLY | O_APPEND | O_NOFOLLOW);
    if (fd < 0) return 1;
    ssize_t n = write(fd, &result, 1);
    return close(fd) == 0 && n == 1 ? 0 : 2;
}
'''

OPENER = r'''
#import <AppKit/AppKit.h>
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 3 || getenv(argv[2])) return 1;
        NSURL *app = [NSURL fileURLWithPath:@(argv[1])];
        NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
        puts("ready"); fflush(stdout);
        char line[32];
        while (fgets(line, sizeof(line), stdin)) {
            NSWorkspaceOpenConfiguration *opts = [NSWorkspaceOpenConfiguration configuration];
            opts.activates = NO;
            opts.createsNewApplicationInstance = YES;
            if (line[0] == '+') opts.environment = @{@(argv[2]): @"published"};
            __block BOOL done = NO;
            __block BOOL ok = NO;
            [workspace openApplicationAtURL:app configuration:opts completionHandler:
                ^(NSRunningApplication *running, NSError *error) {
                    ok = running != nil && error == nil;
                    done = YES;
                }];
            while (!done)
                [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
            puts(ok ? "launched" : "failed"); fflush(stdout);
        }
    }
    return 0;
}
'''


def launchctl(*args, check=True):
    return subprocess.run(["/bin/launchctl", *args], check=check, text=True, capture_output=True)


def acknowledge(opener, expected):
    if not select.select([opener.stdout], [], [], 12)[0] or opener.stdout.readline().strip() != expected:
        raise RuntimeError("The isolated LaunchServices client did not acknowledge the operation")


def main():
    if sys.platform != "darwin" or launchctl("managername").stdout.strip() != "Aqua":
        raise RuntimeError("This experiment requires the current macOS Aqua session")
    if launchctl("manageruid").stdout.strip() != str(os.getuid()):
        raise RuntimeError("Unexpected login session owner")
    nonce = uuid.uuid4().hex
    key = "NCF_LAUNCH_PROBE_" + nonce.upper()
    if key in os.environ or launchctl("getenv", key, check=False).stdout.strip():
        raise RuntimeError("The disposable variable already exists")
    with tempfile.TemporaryDirectory(prefix="ncf-launchservices-") as name:
        root = Path(name).resolve()
        app = root / "NCFLaunchProbe.app"
        binaries = app / "Contents" / "MacOS"
        binaries.mkdir(parents=True)
        result = root / "observed"
        result.touch(mode=0o600)
        (app / "Contents" / "Info.plist").write_bytes(plistlib.dumps({
            "CFBundleExecutable": "probe",
            "CFBundleIdentifier": "local.ncf.launchprobe." + nonce,
            "CFBundlePackageType": "APPL",
            "CFBundleVersion": "1",
            "LSBackgroundOnly": True,
        }))
        (root / "probe.c").write_text(PROBE)
        (root / "opener.m").write_text(OPENER)
        subprocess.run(["/usr/bin/clang", str(root / "probe.c"), "-o", str(binaries / "probe"),
                        "-DTEST_KEY=" + json.dumps(key), "-DRESULT_FILE=" + json.dumps(str(result))], check=True)
        subprocess.run(["/usr/bin/clang", "-fobjc-arc", "-framework", "AppKit", str(root / "opener.m"),
                        "-o", str(root / "opener")], check=True)
        subprocess.run(["/usr/bin/codesign", "--sign", "-", str(app)], check=True)
        with subprocess.Popen([str(root / "opener"), str(app), key], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True) as opener:
            def launch(command="normal"):
                count = result.stat().st_size
                opener.stdin.write(command + "\n")
                opener.stdin.flush()
                acknowledge(opener, "launched")
                deadline = time.monotonic() + 12
                while result.stat().st_size == count:
                    if time.monotonic() >= deadline:
                        raise RuntimeError("Probe application did not report its environment")
                    time.sleep(0.02)
                observed = result.read_text()
                assert len(observed) == count + 1
                return observed[-1]
            try:
                acknowledge(opener, "ready")
                before = launch()
                launchctl("setenv", key, "published")
                assert launchctl("getenv", key).stdout.strip() == "published"
                published = launch()
                positive = launch("+")
                launchctl("unsetenv", key)
                after = launch()
                assert before == after == "-" and positive == "+"
                print(json.dumps({"before": before, "published": published, "explicit": positive,
                                  "withdrawn": after, "openerPreexistedPublication": True}))
            finally:
                try:
                    if launchctl("getenv", key, check=False).stdout.strip() == "published":
                        launchctl("unsetenv", key)
                finally:
                    opener.stdin.close()
                    try:
                        opener.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        opener.terminate()


if __name__ == "__main__":
    main()
