import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';

export interface AuthStatus { authenticated: boolean; mustChangePassword: boolean }
@Injectable({ providedIn: 'root' })
export class AuthApi {
  private readonly http = inject(HttpClient);
  status() { return firstValueFrom(this.http.get<AuthStatus>('/api/auth/status')); }
  login(username: string, password: string) { return firstValueFrom(this.http.post<AuthStatus>('/api/auth/login', { username, password })); }
  changePassword(password: string, currentPassword?: string) { return firstValueFrom(this.http.post<AuthStatus>('/api/auth/change-password', { password, currentPassword })); }
  logout() { return firstValueFrom(this.http.post<{ ok: boolean }>('/api/auth/logout', {})); }
}
