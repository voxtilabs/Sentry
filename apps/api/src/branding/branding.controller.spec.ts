import { BadRequestException } from '@nestjs/common';
import { BrandingController } from './branding.controller';
import type { BrandingService } from './branding.service';

describe('Validación de marca', () => {
  const replace = jest.fn();
  const controller = new BrandingController({ replace } as unknown as BrandingService);
  beforeEach(() => { replace.mockClear(); });

  it('devuelve un error del cliente para colores inválidos sin persistir', () => {
    expect(() => controller.replace({ primaryColor: 'azul' })).toThrow(BadRequestException);
    expect(replace).not.toHaveBeenCalled();
  });

  it('conserva únicamente los campos enviados al servicio', () => {
    controller.replace({ primaryColor: '#112233', logoUri: null });
    expect(replace).toHaveBeenCalledWith({ primaryColor: '#112233', logoUri: null });
  });
});
