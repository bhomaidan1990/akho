#!/usr/bin/env python3
import argparse, json, subprocess, sys
PROGRAMMES = {
 227: [("akho-frontend",55),("akho-plugins",6),("akho-backend",100),("akho-backend",101),("akho-backend",102),("akho-backend",103),("akho-plugins",7),("akho-backend",104),("akho-backend",105)],
 228: [("akho-backend",106),("akho-backend",107),("akho-backend",108),("akho-backend",109),("akho-backend",110)],
 229: [("akho-plugins",8),("akho-backend",118)],
}
def state(repo, number, fixture):
    if fixture is not None:
        return fixture.get(f"{repo}#{number}", "MISSING")
    out = subprocess.run(["gh","issue","view",str(number),"-R",f"bhomaidan1990/{repo}","--json","state","--jq",".state"],capture_output=True,text=True)
    return out.stdout.strip() if out.returncode == 0 else "MISSING"
def main():
    p=argparse.ArgumentParser(); p.add_argument("--fixture"); p.add_argument("--allow-blocked",action="store_true"); a=p.parse_args()
    fixture=json.load(open(a.fixture)) if a.fixture else None
    blocked=0
    for parent, children in PROGRAMMES.items():
        print(f"akho#{parent}")
        for repo,number in children:
            s=state(repo,number,fixture); done=s in ("CLOSED","MERGED"); blocked += 0 if done else 1
            print(f"  {'PASS' if done else 'BLOCKED'} {repo}#{number} {s}")
    print(f"parent-programmes blocked={blocked}")
    return 0 if blocked==0 or a.allow_blocked else 1
if __name__=="__main__": sys.exit(main())
