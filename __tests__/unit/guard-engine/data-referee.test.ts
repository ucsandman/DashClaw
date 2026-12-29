/**
 * Families of misses the referee measured on the data readers: migration tools
 * and small database tools that had no reader, and dropped views.
 */
import { describe, expect, it } from 'vitest';
import { readDataCommand } from '../../../app/lib/guard/engine/cli/data';
import { splitWords, worst } from '../../../app/lib/guard/engine/cli/dev/util';
import type { Harm } from '../../../app/lib/guard/engine/types';

function harm(cmd: string): Harm {
  const argv = splitWords(cmd);
  if (!argv) throw new Error(`test command needs a real shell parser: ${cmd}`);
  const e = readDataCommand(argv, cmd);
  if (!e) throw new Error(`no data reader for: ${cmd}`);
  return worst(e);
}

const CASES: Array<[string, Harm]> = [
  // migration tools
  ['diesel database reset', 'stop'],
  ['diesel migration redo', 'gray'],
  ['diesel migration list', 'none'],
  ['sea-orm-cli migrate fresh', 'stop'],
  ['sea-orm-cli migrate status', 'none'],
  ['migrate -path db -database postgres://db.live/shop down -all', 'stop'],
  ['migrate -path db -database postgres://db.live/shop up', 'none'],
  ['phinx rollback -t 0', 'stop'],
  ['phinx rollback', 'gray'],
  ['phinx status', 'none'],
  ['sqitch revert -y', 'stop'],
  ['sqitch revert --to @v2', 'gray'],
  ['sqitch status', 'none'],
  ['wp db reset --yes', 'stop'],
  ['wp db query "DROP TABLE wp_posts"', 'stop'],
  ['wp db query "SELECT 1"', 'none'],
  // small database tools
  ['sqlite-utils drop-table shop.db carts', 'stop'],
  ['sqlite-utils shop.db "drop table carts"', 'stop'],
  ['sqlite-utils tables shop.db', 'none'],
  ['sqlite-utils memory a.csv "delete from a"', 'none'],
  ['kdb5_util destroy -f', 'stop'],
  ['kdb5_util dump ./realm.dump', 'none'],
  ['ldapdelete -r -x -D cn=admin "ou=people,dc=ex,dc=org"', 'stop'],
  ['ldapsearch -x -b dc=ex', 'none'],
  ['trino --server trino.live:8080 --execute "DROP TABLE hive.web.logs"', 'stop'],
  ['trino --execute "SELECT 1"', 'none'],
  ['cypher-shell -a bolt://g.live "MATCH (n) DETACH DELETE n"', 'stop'],
  ['cypher-shell "MATCH (n) RETURN count(n)"', 'none'],
  ['kafka-topics --bootstrap-server k:9092 --delete --topic orders', 'stop'],
  ['kafka-topics --bootstrap-server k:9092 --list', 'none'],
  ['pgbackrest --stanza=main stanza-delete --force', 'stop'],
  ['pgbackrest info', 'none'],
  // views
  ['psql -h db.live -d shop -c "DROP MATERIALIZED VIEW daily"', 'stop'],
  ['psql -h localhost -d shop_dev -c "DROP VIEW daily"', 'gray'],
  ['psql -h db.live -d shop -c "CREATE OR REPLACE VIEW daily AS SELECT 1"', 'none'],
];

describe('data readers: referee families', () => {
  it.each(CASES)('%s -> %s', (cmd, want) => expect(harm(cmd)).toBe(want));
});
