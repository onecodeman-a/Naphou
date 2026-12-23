import { provideHttpClient } from '@angular/common/http';
import { bootstrapApplication } from '@angular/platform-browser';
import { DropfilesComponent } from './app/dropfiles';

bootstrapApplication(DropfilesComponent, { providers: [provideHttpClient()] }).catch(console.error);
