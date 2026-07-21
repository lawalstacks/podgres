import urllib.request, json, sys

KEY = 'pod_v1_bQ2HS2UoTKhlRg9rraVvdEqPXQ2e3iV044YWDuyhOWk'
DB_ID = 'test-drizzle-1'
BASE = 'https://podgres.lawalqozim.workers.dev'
hdr = {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + KEY, 'User-Agent': 'curl/8'}

sql = 'insert into "raw_test" ("id", "name", "email") values (default, $1, $2) returning "id", "name", "email"'

req2 = urllib.request.Request(
    BASE + '/v1/databases/' + DB_ID + '/orm-proxy',
    data=json.dumps({'sql': sql, 'params': ['Alice', 'a@b.com'], 'method': 'all'}).encode(),
    headers={**hdr, 'X-ORM-Adapter': 'drizzle'}
)
try:
    orm = json.loads(urllib.request.urlopen(req2).read())
    print('fields:', json.dumps(orm.get('fields'), indent=2))
    print('rows:', json.dumps(orm.get('rows'), indent=2))
except urllib.error.HTTPError as e:
    print('HTTP Error:', e.code, e.read().decode())
