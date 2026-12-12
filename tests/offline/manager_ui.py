"""Optional real browser test. Requires Python Playwright and local Chromium; no external site or model."""
from pathlib import Path
import os, re, shutil, subprocess, sys
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from playwright.sync_api import sync_playwright, expect
root=Path(__file__).resolve().parents[2]; proc=subprocess.Popen(['node','scripts/desk.mjs'],cwd=root,text=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
try:
    proc.stdout.readline(); addr=proc.stdout.readline().strip()
    if not re.fullmatch(r'http://127\.0\.0\.1:[0-9]+/#[A-Za-z0-9_-]+',addr): raise RuntimeError('No local listener: '+proc.stderr.read()[:180])
    host,_,token=addr.partition('/#')
    for key,origin in [('',host),(token,'http://invalid.local')]:
        q=Request(host+'/api',data=b'{"action":"new"}',headers={'Content-Type':'application/json','Origin':origin,'X-Pi-Pa-Key':key})
        try: urlopen(q,timeout=4); raise AssertionError('unauthorized request accepted')
        except HTTPError as e: assert e.code==403
    with sync_playwright() as pw:
        exe=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium') or shutil.which('chrome'); browser=pw.chromium.launch(executable_path=exe,headless=True)
        page=browser.new_page(viewport={'width':1050,'height':750}); errors=[];page.on('pageerror',lambda e: errors.append(str(e)))
        page.goto(addr); group=page.get_by_role('group',name='Режим Чат 1',exact=True)
        expect(group.get_by_role('button',name='Work')).to_have_attribute('aria-pressed','true',timeout=12000)
        group.get_by_role('button',name='Ask').click(); expect(group.get_by_role('button',name='Ask')).to_have_attribute('aria-pressed','true',timeout=12000)
        page.reload();expect(group.get_by_role('button',name='Ask')).to_have_attribute('aria-pressed','true',timeout=12000)
        page.get_by_role('button',name='+ Новый чат').click(); expect(page.get_by_role('heading',name='Чат 2')).to_be_visible(timeout=12000)
        expect(group.get_by_role('button',name='Ask')).to_have_attribute('aria-pressed','true');assert not errors,errors
        if len(sys.argv)>1:page.screenshot(path=sys.argv[1],full_page=True)
        browser.close()
    print('Chromium: Work → Ask → reload; second chat isolated; empty token + wrong Origin rejected. PASS')
finally:
    proc.terminate()
    try:proc.wait(timeout=8)
    except subprocess.TimeoutExpired:proc.kill();proc.wait()
