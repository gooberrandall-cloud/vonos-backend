import { Module } from '@nestjs/common';
import { MailService } from './mail.service';

/** Transactional mail (Resend). Import this module wherever mail is sent. */
@Module({
  providers: [MailService],
  exports: [MailService],
})
export class MailModule {}
