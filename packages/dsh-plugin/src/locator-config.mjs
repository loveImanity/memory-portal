import {lstatSync,statSync} from 'node:fs';
import {dirname} from 'node:path';
import {check} from './domain.mjs';

/** A missing folder is allowed only under an existing directory. No writes or directory scans. */
export function assertDirectoryCandidate(path){
  // Callers supply a resolved, length-bounded absolute path. Each walk step shortens it.
  let candidate=path;
  for(;;){
    const entry=lstatSync(candidate,{throwIfNoEntry:false});
    if(entry){
      const directory=entry.isSymbolicLink()?statSync(candidate).isDirectory():entry.isDirectory();
      check(directory,'invalid_directory_candidate');
      return;
    }
    const parent=dirname(candidate);
    check(parent!==candidate,'invalid_directory_candidate');
    candidate=parent;
  }
}
