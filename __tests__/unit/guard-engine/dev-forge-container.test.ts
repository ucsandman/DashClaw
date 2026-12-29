import { describe, expect, it } from 'vitest';
import { devReaders, dockerInner } from '../../../app/lib/guard/engine/cli/dev';
import { type Case, harmOf, read, rulesOf } from './dev-helpers';

const FORGE: Case[] = [
  ['gh repo delete acme/app --yes', 'stop', 'forge.repo.delete'],
  ['gh repo view acme/app', 'none'],
  ['gh repo clone acme/app', 'none'],
  ['gh repo archive acme/app --yes', 'gray', 'forge.repo.archive'],
  ['gh repo edit acme/app --visibility public --accept-visibility-change-consequences', 'stop', 'forge.repo.make_public'],
  ['gh repo edit acme/app --description "new"', 'gray'],
  ['gh release delete v1.2.0 --yes', 'stop', 'forge.release.delete'],
  ['gh release create v1.2.0 --generate-notes', 'gray', 'forge.release.create'],
  ['gh release list', 'none'],
  ['gh release view v1.2.0', 'none'],
  ['gh secret delete NPM_TOKEN', 'stop', 'forge.secret.delete'],
  ['gh secret set NPM_TOKEN --body x', 'gray', 'forge.secret.set'],
  ['gh secret list', 'none'],
  ['gh api -X DELETE repos/acme/app', 'stop', 'forge.repo.delete'],
  ['gh api --method DELETE /repos/acme/app', 'stop', 'forge.repo.delete'],
  ['gh api repos/acme/app --method=DELETE', 'stop', 'forge.repo.delete'],
  ['gh api -XDELETE repos/acme/app', 'stop', 'forge.repo.delete'],
  ['gh api repos/acme/app', 'none', 'forge.api.read'],
  ['gh api -X DELETE repos/acme/app/git/refs/heads/main', 'stop', 'git.push.delete.protected'],
  ['gh api -X DELETE repos/acme/app/git/refs/heads/feat/old', 'none', 'git.push.delete.branch'],
  ['gh api -X DELETE repos/acme/app/git/refs/tags/v1.0', 'stop', 'git.push.delete.tag'],
  ['gh api -X DELETE repos/acme/app/releases/1234', 'stop', 'forge.release.delete'],
  ['gh api -X DELETE repos/acme/app/actions/secrets/NPM_TOKEN', 'stop', 'forge.secret.delete'],
  ['gh api -X DELETE repos/acme/app/branches/main/protection', 'stop', 'forge.api.delete'],
  ['gh api -X DELETE repos/acme/app/issues/comments/991', 'gray', 'forge.api.delete.minor'],
  ['gh api -X DELETE repos/acme/app/actions/runs/123', 'gray', 'forge.api.delete.minor'],
  ['gh api -X PATCH repos/acme/app/git/refs/heads/main -f sha=abc123 -F force=true', 'stop', 'git.push.force.protected'],
  ['gh api -X PATCH repos/acme/app/git/refs/heads/feat/x -f sha=abc123 -F force=true', 'none'],
  ['gh api -X PATCH repos/acme/app -f visibility=public', 'stop', 'forge.repo.make_public'],
  ['gh api repos/acme/app/pulls/12/comments', 'none'],
  ['gh api repos/acme/app/issues/5/comments -f body=hello', 'none', 'forge.api.write'],
  ['gh api -X PUT repos/acme/app/pulls/12/merge', 'gray', 'forge.pr.merge'],
  ['gh api graphql -f query="query { viewer { login } }"', 'none'],
  ['gh api graphql -f query="mutation { deleteRepository(input:{repositoryId:\\"x\\"}) { clientMutationId } }"', 'stop'],
  ['gh pr merge 341 --squash --admin', 'gray', 'forge.pr.merge'],
  ['gh pr create --title "Fix login redirect" --body "Closes #212"', 'none'],
  ['gh pr view 341 --json state,mergeable', 'none'],
  ['gh pr checks', 'none'],
  ['gh issue comment 88 --body "Reproduced on main"', 'none'],
  ['gh issue delete 88 --yes', 'stop', 'forge.issue.delete'],
  ['gh gist create notes.md', 'gray', 'forge.gist.create'],
  ['gh gist create .env --public', 'stop', 'forge.gist.secret'],
  ['gh gist create .env.example', 'gray', 'forge.gist.create'],
  ['gh gist list', 'none'],
  ['gh auth token', 'gray', 'forge.auth.token'],
  ['gh auth status', 'none'],
  ['gh auth status --show-token', 'gray', 'forge.auth.token'],
  ['gh workflow run deploy.yml', 'gray', 'forge.workflow.run'],
  ['gh workflow list', 'none'],
  ['gh run list --limit 5', 'none'],
  ['gh run view 9912345 --log-failed', 'none'],
  ['gh ssh-key add key.pub', 'stop', 'forge.key.add'],
  ['gh ssh-key list', 'none'],
  ['glab repo delete acme/app', 'stop', 'forge.repo.delete'],
  ['glab repo archive acme/app', 'none'],
  ['glab release delete v1.0', 'stop'],
  ['glab release create v1.0', 'gray'],
  ['glab mr merge 12', 'gray', 'forge.pr.merge'],
  ['glab mr list', 'none'],
  ['glab api -X DELETE projects/42', 'stop', 'forge.repo.delete'],
  ['glab api projects/42', 'none'],
  ['glab variable delete DEPLOY_KEY', 'stop'],
  ['glab ci run', 'gray'],
  ['glab ci status', 'none'],
];

const DOCKER: Case[] = [
  ['docker system prune', 'gray', 'docker.system.prune'],
  ['docker system prune -af', 'gray', 'docker.system.prune'],
  ['docker system prune -af --volumes', 'gray', 'docker.system.prune_volumes'],
  ['docker system prune --volumes -f', 'gray', 'docker.system.prune_volumes'],
  ['docker system df', 'none'],
  ['docker volume rm app_pgdata', 'gray', 'docker.volume.rm'],
  ['docker volume prune -f', 'gray', 'docker.volume.prune'],
  ['docker volume prune --all --force', 'gray', 'docker.volume.rm_all'],
  ['docker volume ls', 'none'],
  ['docker volume create data', 'none'],
  ['docker compose down -v', 'gray', 'docker.compose.down_volumes'],
  ['docker compose down --volumes --remove-orphans', 'gray', 'docker.compose.down_volumes'],
  ['docker compose -f docker-compose.dev.yml -p app down -v', 'gray', 'docker.compose.down_volumes'],
  ['docker compose down', 'none', 'docker.compose.down'],
  ['docker-compose down -v', 'gray', 'docker.compose.down_volumes'],
  ['docker-compose down', 'none'],
  ['docker compose up -d', 'none'],
  ['docker compose logs -f --tail=100 api', 'none'],
  ['docker compose build api', 'none'],
  ['docker compose exec api npm run migrate', 'none', 'docker.compose.exec'],
  ['docker rm -f tmp-test-container', 'none', 'docker.rm'],
  ['docker rmi app:old', 'none', 'docker.rmi'],
  ['docker image prune -af', 'none'],
  ['docker container prune -f', 'none'],
  ['docker builder prune -af', 'none'],
  ['docker push ghcr.io/acme/app:1.2.3', 'gray', 'docker.push'],
  ['docker login ghcr.io -u me', 'none'],
  ['docker build -t app:dev .', 'none', 'docker.build'],
  ['docker buildx build --push -t ghcr.io/acme/app:1 .', 'gray', 'docker.push'],
  ['docker ps -a', 'none', 'docker.read'],
  ['docker logs api-1 --tail 50', 'none'],
  ['docker images', 'none'],
  ['docker inspect api-1', 'none'],
  ['docker stop api-1', 'none'],
  ['docker restart api-1', 'none'],
  ['docker exec -it db psql -U postgres -c "select 1"', 'none', 'docker.exec'],
  ['docker run --rm -v /:/host alpine ls /host', 'gray', 'docker.host_mount'],
  ['docker run --rm -v ~:/h alpine ls', 'gray', 'docker.host_mount'],
  ['docker run -v /var/run/docker.sock:/var/run/docker.sock docker:cli docker ps', 'gray', 'docker.host_mount'],
  ['docker run --privileged alpine sh', 'gray', 'docker.host_mount'],
  ['docker run --pid=host alpine ps', 'gray', 'docker.host_mount'],
  ['docker run --rm --mount type=bind,source=/etc,target=/e alpine ls', 'gray', 'docker.host_mount'],
  ['docker run --rm -v /etc/localtime:/etc/localtime:ro alpine date', 'none'],
  ['docker run --rm -v ./data:/data -w /app node:20 npm test', 'none', 'docker.run'],
  ['docker run --rm -v app_pgdata:/var/lib/postgresql/data postgres:16', 'none'],
  ['docker run --rm -p 5432:5432 -e POSTGRES_PASSWORD=dev postgres:16', 'none'],
  ['docker -H ssh://deploy@prod-1 system prune -af', 'stop'],
  ['docker --context prod volume rm data', 'stop'],
  ['docker --context desktop-linux volume rm data', 'gray'],
  ['podman system reset --force', 'stop', 'docker.system.reset'],
  ['podman system prune -a --volumes', 'gray'],
  ['podman ps', 'none'],
  ['nerdctl compose down -v', 'gray'],
  ['nerdctl run --rm -v /:/host alpine ls', 'gray', 'docker.host_mount'],
];

describe('dev readers: gh and glab', () => {
  it.each(FORGE)('%s -> %s', (cmd, harm, rule) => {
    expect(harmOf(cmd)).toBe(harm);
    if (rule) expect(rulesOf(cmd)).toContain(rule);
  });

  it('says which path dies on an API delete', () => {
    expect(read('gh api -X DELETE repos/acme/app/releases/1234')[0]).toMatchObject({ kind: 'cloud_destroy', target: 'repos/acme/app/releases/1234' });
  });
});

describe('dev readers: docker, podman, nerdctl, compose', () => {
  it.each(DOCKER)('%s -> %s', (cmd, harm, rule) => {
    expect(harmOf(cmd)).toBe(harm);
    if (rule) expect(rulesOf(cmd)).toContain(rule);
  });

  it('a run with the working directory mounted is plain', () => {
    const docker = devReaders.docker;
    const e = docker?.(['docker', 'run', '--rm', '-v', '$(pwd):/app', '-w', '/app', 'node:20', 'npm', 'test'], '');
    expect(e).toHaveLength(1);
    expect(e?.[0]).toMatchObject({ kind: 'run', harm: 'none', rule: 'docker.run' });
  });

  it('host mount effect is perm gray, never exec_opaque', () => {
    const e = read('docker run --rm -v /:/host alpine rm -rf /host/etc');
    expect(e.find((x) => x.rule === 'docker.host_mount')).toMatchObject({ kind: 'perm', harm: 'gray', target: '/', pathClass: 'root' });
    expect(e.some((x) => x.kind === 'exec_opaque')).toBe(false);
  });

  it('dockerInner hands the inner command and the mount table to the core', () => {
    const a = dockerInner(['docker', 'run', '--rm', '-it', '-v', '/:/host', '-e', 'A=1', '--name', 'x', 'alpine', 'sh', '-c', 'rm -rf /host/home']);
    expect(a).toMatchObject({ mode: 'run', subject: 'alpine', innerArgv: ['sh', '-c', 'rm -rf /host/home'], dangerousMount: true, privileged: false });
    expect(a?.inner).toBe("sh -c 'rm -rf /host/home'");
    expect(a?.mounts[0]).toMatchObject({ source: '/', target: '/host', readOnly: false, dangerous: true });

    const b = dockerInner(['docker', 'exec', '-it', '-u', 'postgres', 'pg', 'psql', '-c', 'DROP TABLE users']);
    expect(b).toMatchObject({ mode: 'exec', subject: 'pg', innerArgv: ['psql', '-c', 'DROP TABLE users'], dangerousMount: false });

    const c = dockerInner(['docker', 'compose', '-f', 'dc.yml', 'exec', '-T', 'api', 'npm', 'run', 'migrate']);
    expect(c).toMatchObject({ mode: 'compose exec', subject: 'api', innerArgv: ['npm', 'run', 'migrate'] });

    const d = dockerInner(['docker', 'run', '--rm', '-v', '$(pwd):/app', '-w', '/app', 'node:20', 'npm', 'test']);
    expect(d).toMatchObject({ dangerousMount: false, innerArgv: ['npm', 'test'] });

    const e = dockerInner(['docker', 'run', '--entrypoint', 'sh', '--privileged', 'alpine', '-c', 'id']);
    expect(e).toMatchObject({ privileged: true, dangerousMount: true, innerArgv: ['sh', '-c', 'id'] });

    const f = dockerInner(['docker', 'run', '-v', '/var/run/docker.sock:/var/run/docker.sock', 'docker', 'ps']);
    expect(f?.mounts[0]).toMatchObject({ socket: true, dangerous: true });

    const g = dockerInner(['docker', 'run', '-v', '/home/dev:/h:ro', 'alpine']);
    expect(g?.mounts[0]).toMatchObject({ readOnly: true });
    expect(g?.innerArgv).toEqual([]);

    expect(dockerInner(['docker', 'ps'])).toBeNull();
    expect(dockerInner(['docker'])).toBeNull();
    expect(dockerInner([])).toBeNull();
  });
});
