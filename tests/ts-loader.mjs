import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';

export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL && context.parentURL.endsWith('.ts')
      && specifier.startsWith('./') && !/\\.[a-z0-9]+$/i.test(specifier)) {
    try {
      return await nextResolve(specifier + '.ts', context);
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.endsWith('.ts')) {
    const source = await readFile(new URL(url), 'utf8');
    const result = await transform(source, {
      loader: 'ts',
      format: 'esm',
      target: 'node20',
      sourcemap: 'inline',
    });
    return {
      format: 'module',
      shortCircuit: true,
      source: result.code,
    };
  }
  return nextLoad(url, context);
}
